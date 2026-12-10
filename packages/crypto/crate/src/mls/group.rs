//! Group operations (`spec/groups.md`). Every operation is stateless for the caller: it
//! takes the encrypted state blob, runs on a fresh in-memory provider and returns the new
//! blob, so the caller can store it in one transaction with a version check ("one writer
//! per group per device"). A commit is built and kept pending; it is merged only after
//! the relay accepted it (`merge_pending`), or dropped (`clear_pending`).

use std::collections::BTreeSet;

use ed25519_dalek::Signer as _;
use openmls::ciphersuite::hash_ref::ProposalRef;
use openmls::ciphersuite::signable::Verifiable;
use openmls::ciphersuite::signature::OpenMlsSignaturePublicKey;
use openmls::prelude::tls_codec::{Deserialize as _, Serialize as _};
use openmls::prelude::*;
use openmls_traits::signatures::{Signer, SignerError};
use openmls_traits::types::SignatureScheme;
use openmls_traits::OpenMlsProvider;
use zeroize::Zeroizing;

use crate::bytes::fill_random;
use crate::keys::{DeviceKeys, KEY_LENGTH};
use crate::mls::binding::Binding;
use crate::mls::binding::{make_binding, verify_binding};
use crate::mls::provider::{CollabProvider, CIPHERSUITE};
use crate::mls::rules::{
    admins_extension, admins_of, check_commit, check_group, leaf_info, person_extension,
    required_capabilities, tree_leaves, CommitSummary, Person, Revocations, RuleError,
    COLLAB_ADMINS, COLLAB_PERSON, PERSON_ID_LENGTH,
};
use crate::mls::state::{
    deserialize_storage, load_pending, load_state, open_blob, save_pending, save_state, seal_blob,
    serialize_storage, IDENTITY_LABEL,
};

/// Padding of application messages (`spec/groups.md`, "MLS profile").
pub const PADDING: usize = 256;
/// Application messages of up to this many past epochs still decrypt.
pub const MAX_PAST_EPOCHS: usize = 2;
/// Lifetime of a key package (24 hours).
pub const KEY_PACKAGE_LIFETIME_SECONDS: u64 = 24 * 60 * 60;
/// Largest group id.
pub const MAX_GROUP_ID_LENGTH: usize = 64;

/// A failure of a group operation. Messages are static and contain no secrets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MlsError {
    /// Machine-readable code: `invalid_input`, `mls_failed`, `rule_violation`,
    /// `wrong_group`, `wrong_sender`, `no_pending_commit`, `state_failed`.
    pub code: &'static str,
    /// Human-readable reason.
    pub message: &'static str,
}

impl core::fmt::Display for MlsError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for MlsError {}

type R<T> = Result<T, MlsError>;

fn err(code: &'static str, message: &'static str) -> MlsError {
    MlsError { code, message }
}

fn mls<E>(message: &'static str) -> impl FnOnce(E) -> MlsError {
    move |_| err("mls_failed", message)
}

fn rule(e: RuleError) -> MlsError {
    err("rule_violation", e.0)
}

impl From<crate::errors::CryptoError> for MlsError {
    fn from(e: crate::errors::CryptoError) -> Self {
        err("state_failed", e.message())
    }
}

// ---- identity

/// The device's MLS signature key with its binding. Implements OpenMLS's `Signer`.
pub struct MlsIdentity {
    seed: Zeroizing<[u8; KEY_LENGTH]>,
    public: [u8; KEY_LENGTH],
    binding: Vec<u8>,
    device_id: String,
}

impl core::fmt::Debug for MlsIdentity {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("MlsIdentity")
            .field("device_id", &self.device_id)
            .finish_non_exhaustive()
    }
}

impl Signer for MlsIdentity {
    fn sign(&self, payload: &[u8]) -> Result<Vec<u8>, SignerError> {
        let key = ed25519_dalek::SigningKey::from_bytes(&self.seed);
        Ok(key.sign(payload).to_bytes().to_vec())
    }

    fn signature_scheme(&self) -> SignatureScheme {
        SignatureScheme::ED25519
    }
}

impl MlsIdentity {
    /// A new MLS signature key for `device`, bound to it at `created_ms`.
    pub fn generate(device: &DeviceKeys, created_ms: u64) -> R<Self> {
        let mut seed = Zeroizing::new([0u8; KEY_LENGTH]);
        fill_random(&mut seed[..]);
        Self::from_seed(device, seed, created_ms)
    }

    fn from_seed(
        device: &DeviceKeys,
        seed: Zeroizing<[u8; KEY_LENGTH]>,
        created_ms: u64,
    ) -> R<Self> {
        let public = ed25519_dalek::SigningKey::from_bytes(&seed)
            .verifying_key()
            .to_bytes();
        let binding = make_binding(device, &public, created_ms)?;
        let device_id = verify_binding(&binding)
            .ok_or(err("invalid_input", "binding"))?
            .device_id;
        Ok(Self {
            seed,
            public,
            binding,
            device_id,
        })
    }

    /// The signed binding (the MLS credential identity).
    pub fn binding(&self) -> &[u8] {
        &self.binding
    }

    /// The device id.
    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    /// The MLS signature public key.
    pub fn public_key(&self) -> &[u8; KEY_LENGTH] {
        &self.public
    }

    /// Encrypts the identity under the MLS key.
    pub fn wrap(&self, mls_key: &[u8]) -> R<Vec<u8>> {
        let mut plaintext = Zeroizing::new(self.seed.to_vec());
        plaintext.extend_from_slice(&self.binding);
        Ok(seal_blob(
            mls_key,
            IDENTITY_LABEL,
            self.device_id.as_bytes(),
            &plaintext,
        )?)
    }

    /// Decrypts an identity of `device`; fails when it belongs to another device.
    pub fn unwrap(blob: &[u8], mls_key: &[u8], device: &DeviceKeys) -> R<Self> {
        let device_id = crate::keys::device_id_from_signing_key(&device.public_keys().signing)?;
        let plaintext = open_blob(mls_key, IDENTITY_LABEL, device_id.as_bytes(), blob)?;
        if plaintext.len() <= KEY_LENGTH {
            return Err(err("state_failed", "malformed identity"));
        }
        let mut seed = Zeroizing::new([0u8; KEY_LENGTH]);
        seed.copy_from_slice(&plaintext[..KEY_LENGTH]);
        let binding = plaintext[KEY_LENGTH..].to_vec();
        let b = verify_binding(&binding).ok_or(err("state_failed", "invalid binding"))?;
        let public = ed25519_dalek::SigningKey::from_bytes(&seed)
            .verifying_key()
            .to_bytes();
        if b.device_id != device_id || b.mls_signature_public_key != public {
            return Err(err("state_failed", "identity of another device"));
        }
        Ok(Self {
            seed,
            public,
            binding,
            device_id,
        })
    }

    fn credential(&self) -> CredentialWithKey {
        CredentialWithKey {
            credential: BasicCredential::new(self.binding.clone()).into(),
            signature_key: SignaturePublicKey::from(self.public.to_vec()),
        }
    }
}

// ---- configuration

fn capabilities() -> Capabilities {
    Capabilities::builder()
        .ciphersuites(vec![CIPHERSUITE])
        .extensions(vec![
            ExtensionType::Unknown(COLLAB_ADMINS),
            ExtensionType::Unknown(COLLAB_PERSON),
        ])
        .proposals(vec![ProposalType::SelfRemove])
        .credentials(vec![CredentialType::Basic])
        .build()
}

fn wire_format() -> WireFormatPolicy {
    // Handshake messages as PublicMessage, in and out (the relay checks them);
    // application messages are always PrivateMessage.
    PURE_PLAINTEXT_WIRE_FORMAT_POLICY
}

fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder()
        .wire_format_policy(wire_format())
        .padding_size(PADDING)
        .max_past_epochs(MAX_PAST_EPOCHS)
        .use_ratchet_tree_extension(true)
        .build()
}

fn check_group_id(group_id: &[u8]) -> R<()> {
    if group_id.is_empty() || group_id.len() > MAX_GROUP_ID_LENGTH {
        return Err(err("invalid_input", "group id length"));
    }
    Ok(())
}

fn load(blob: &[u8], mls_key: &[u8], group_id: &[u8]) -> R<(CollabProvider, MlsGroup)> {
    check_group_id(group_id)?;
    let provider = CollabProvider::with_storage(load_state(blob, mls_key, group_id)?);
    let group = MlsGroup::load(provider.storage(), &GroupId::from_slice(group_id))
        .map_err(mls("load group"))?
        .ok_or(err("wrong_group", "no such group in the state"))?;
    Ok((provider, group))
}

fn save(provider: &CollabProvider, mls_key: &[u8], group_id: &[u8]) -> R<Vec<u8>> {
    Ok(save_state(&provider.storage, mls_key, group_id)?)
}

fn out_bytes(message: &MlsMessageOut) -> R<Vec<u8>> {
    message
        .tls_serialize_detached()
        .map_err(mls("serialize message"))
}

fn message_in(bytes: &[u8]) -> R<MlsMessageIn> {
    let mut slice = bytes;
    let m = MlsMessageIn::tls_deserialize(&mut slice).map_err(mls("parse message"))?;
    if !slice.is_empty() {
        return Err(err("invalid_input", "trailing bytes after message"));
    }
    Ok(m)
}

fn group_info_out(
    group: &MlsGroup,
    provider: &CollabProvider,
    identity: &MlsIdentity,
) -> R<Vec<u8>> {
    let info = group
        .export_group_info(provider.crypto(), identity, true)
        .map_err(mls("export group info"))?;
    out_bytes(&info)
}

// ---- operations

/// Creates a group with the caller as its first member and admin.
pub fn create_group(
    identity: &MlsIdentity,
    mls_key: &[u8],
    group_id: &[u8],
    person_id: [u8; PERSON_ID_LENGTH],
) -> R<Vec<u8>> {
    check_group_id(group_id)?;
    let provider = CollabProvider::default();
    let admins: BTreeSet<String> = [identity.device_id.clone()].into();
    let person = Person {
        person_id,
        added_by: identity.device_id.clone(),
    };
    let gce = Extensions::from_vec(vec![
        admins_extension(&admins).map_err(rule)?,
        required_capabilities(),
    ])
    .map_err(mls("group context extensions"))?;
    let leaf_ext = Extensions::single(person_extension(&person).map_err(rule)?)
        .map_err(mls("leaf extensions"))?;
    let config = MlsGroupCreateConfig::builder()
        .ciphersuite(CIPHERSUITE)
        .wire_format_policy(wire_format())
        .padding_size(PADDING)
        .max_past_epochs(MAX_PAST_EPOCHS)
        .use_ratchet_tree_extension(true)
        .capabilities(capabilities())
        .with_group_context_extensions(gce)
        .with_leaf_node_extensions(leaf_ext)
        .map_err(mls("leaf node extensions"))?
        .build();
    MlsGroup::new_with_group_id(
        &provider,
        identity,
        &config,
        GroupId::from_slice(group_id),
        identity.credential(),
    )
    .map_err(mls("create group"))?;
    save(&provider, mls_key, group_id)
}

/// A key package and the encrypted state holding its private keys.
pub struct KeyPackageOut {
    /// The serialized `MlsMessage` carrying the key package.
    pub key_package: Vec<u8>,
    /// The pending-join state (for [`join_from_welcome`]).
    pub pending: Vec<u8>,
}

/// A fresh key package for one join, carrying the person and who adds the device.
pub fn create_key_package(
    identity: &MlsIdentity,
    mls_key: &[u8],
    pending_id: &[u8],
    person: &Person,
) -> R<KeyPackageOut> {
    check_group_id(pending_id)?;
    let provider = CollabProvider::default();
    let bundle = KeyPackage::builder()
        .key_package_lifetime(Lifetime::new(KEY_PACKAGE_LIFETIME_SECONDS))
        .leaf_node_capabilities(capabilities())
        .leaf_node_extensions(
            Extensions::single(person_extension(person).map_err(rule)?)
                .map_err(mls("leaf extensions"))?,
        )
        .build(CIPHERSUITE, &provider, identity, identity.credential())
        .map_err(mls("build key package"))?;
    let message = MlsMessageOut::from(bundle.key_package().clone());
    Ok(KeyPackageOut {
        key_package: out_bytes(&message)?,
        pending: save_pending(&provider.storage, mls_key, pending_id)?,
    })
}

/// The output of a commit.
#[derive(Debug)]
pub struct CommitOut {
    /// The new state (the commit is pending until merged).
    pub state: Vec<u8>,
    /// The commit (`PublicMessage`).
    pub commit: Vec<u8>,
    /// The Welcome for added devices, if any.
    pub welcome: Option<Vec<u8>>,
    /// The GroupInfo of the new epoch (with external_pub and the ratchet tree).
    pub group_info: Vec<u8>,
    /// Device ids of added leaves.
    pub added: Vec<String>,
}

/// What a commit changes: adds (key packages), removes (leaf indices), the admins.
#[derive(Default)]
pub struct Changes {
    /// Serialized key packages (`MlsMessage`) to add.
    pub adds: Vec<Vec<u8>>,
    /// Leaf indices to remove.
    pub removes: Vec<u32>,
    /// New admin devices (`None`: unchanged).
    pub admins: Option<BTreeSet<String>>,
}

/// What a key package says about its leaf: checked signature, binding and
/// `collab_person`, so the adding device can compare it with what it expects.
pub fn inspect_key_package(key_package: &[u8]) -> R<crate::mls::rules::LeafInfo> {
    let provider = CollabProvider::default();
    let MlsMessageBodyIn::KeyPackage(kp) = message_in(key_package)?.extract() else {
        return Err(err("invalid_input", "not a key package"));
    };
    let kp = kp
        .validate(provider.crypto(), ProtocolVersion::Mls10)
        .map_err(mls("invalid key package"))?;
    leaf_info(kp.leaf_node()).map_err(rule)
}

/// Builds a commit (with any pending by-reference proposals) and checks it against the
/// rules before it is sent; the commit stays pending.
pub fn commit(
    state: &[u8],
    identity: &MlsIdentity,
    mls_key: &[u8],
    group_id: &[u8],
    changes: &Changes,
    revocations: &dyn Revocations,
) -> R<CommitOut> {
    let (provider, mut group) = load(state, mls_key, group_id)?;
    let mut key_packages = Vec::new();
    let mut added = Vec::new();
    for kp in &changes.adds {
        let MlsMessageBodyIn::KeyPackage(kp) = message_in(kp)?.extract() else {
            return Err(err("invalid_input", "not a key package"));
        };
        let kp = kp
            .validate(provider.crypto(), ProtocolVersion::Mls10)
            .map_err(mls("invalid key package"))?;
        added.push(leaf_info(kp.leaf_node()).map_err(rule)?.binding.device_id);
        key_packages.push(kp);
    }
    // Devices leaving with this commit (removed, or a pending self-removal) stop being
    // admins: when the caller did not set the admins, the commit drops them.
    let admins = match &changes.admins {
        Some(a) => Some(a.clone()),
        None => {
            let mut leaving: Vec<LeafNodeIndex> = changes
                .removes
                .iter()
                .map(|i| LeafNodeIndex::new(*i))
                .collect();
            for p in group.pending_proposals() {
                if let (Proposal::SelfRemove, Sender::Member(l)) = (p.proposal(), p.sender()) {
                    leaving.push(*l);
                }
            }
            let mut gone = BTreeSet::new();
            for l in leaving {
                if let Some(leaf) = group.public_group().leaf(l) {
                    gone.insert(leaf_info(leaf).map_err(rule)?.binding.device_id);
                }
            }
            let current = admins_of(group.extensions()).map_err(rule)?;
            if current.iter().any(|a| gone.contains(a)) {
                Some(
                    current
                        .difference(&gone)
                        .cloned()
                        .collect::<BTreeSet<String>>(),
                )
            } else {
                None
            }
        }
    };
    let mut builder = group
        .commit_builder()
        .propose_adds(key_packages)
        .propose_removals(changes.removes.iter().map(|i| LeafNodeIndex::new(*i)));
    if let Some(admins) = &admins {
        let gce = Extensions::from_vec(vec![
            admins_extension(admins).map_err(rule)?,
            required_capabilities(),
        ])
        .map_err(mls("group context extensions"))?;
        builder = builder
            .propose_group_context_extensions(gce)
            .map_err(mls("group context extensions"))?;
    }
    let bundle = builder
        .load_psks(provider.storage())
        .map_err(mls("load psks"))?
        .build(provider.rand(), provider.crypto(), identity, |_| true)
        .map_err(mls("build commit"))?
        .stage_commit(&provider)
        .map_err(mls("stage commit"))?;
    let staged = group
        .pending_commit()
        .ok_or(err("mls_failed", "no pending commit"))?;
    let own = Sender::Member(group.own_leaf_index());
    if let Err(e) = check_commit(group.public_group(), &own, staged, revocations) {
        group
            .clear_pending_commit(provider.storage())
            .map_err(mls("clear pending"))?;
        return Err(rule(e));
    }
    let (commit, welcome, _) = bundle.into_messages();
    // The GroupInfo of the new epoch is exported after merging; the relay needs it with
    // the commit, so it is made from a copy of the state with the commit merged.
    let state_out = save(&provider, mls_key, group_id)?;
    let group_info = {
        let (p2, mut g2) = load(&state_out, mls_key, group_id)?;
        g2.merge_pending_commit(&p2)
            .map_err(mls("merge for group info"))?;
        group_info_out(&g2, &p2, identity)?
    };
    Ok(CommitOut {
        state: state_out,
        commit: out_bytes(&commit)?,
        welcome: welcome.map(|w| out_bytes(&w)).transpose()?,
        group_info,
        added,
    })
}

/// Merges the pending commit (the relay accepted it).
pub fn merge_pending(state: &[u8], mls_key: &[u8], group_id: &[u8]) -> R<Vec<u8>> {
    let (provider, mut group) = load(state, mls_key, group_id)?;
    if group.pending_commit().is_none() {
        return Err(err("no_pending_commit", "nothing to merge"));
    }
    group
        .merge_pending_commit(&provider)
        .map_err(mls("merge commit"))?;
    save(&provider, mls_key, group_id)
}

/// Drops the pending commit (the relay refused it).
pub fn clear_pending(state: &[u8], mls_key: &[u8], group_id: &[u8]) -> R<Vec<u8>> {
    let (provider, mut group) = load(state, mls_key, group_id)?;
    group
        .clear_pending_commit(provider.storage())
        .map_err(mls("clear pending"))?;
    save(&provider, mls_key, group_id)
}

/// Joins from a Welcome: only for `expected_group_id`, only when the GroupInfo is signed
/// by `expected_inviter` (a device id), and only when the group obeys the rules.
pub fn join_from_welcome(
    pending: &[u8],
    mls_key: &[u8],
    pending_id: &[u8],
    welcome: &[u8],
    expected_group_id: &[u8],
    expected_inviter: &str,
) -> R<Vec<u8>> {
    check_group_id(expected_group_id)?;
    let provider = CollabProvider::with_storage(load_pending(pending, mls_key, pending_id)?);
    let MlsMessageBodyIn::Welcome(welcome) = message_in(welcome)?.extract() else {
        return Err(err("invalid_input", "not a welcome"));
    };
    // Leaf lifetimes are not checked here: they were checked when each Add was made,
    // and a leaf keeps its key package's lifetime until its device updates it.
    let staged = StagedWelcome::build_from_welcome(&provider, &join_config(), welcome)
        .map_err(mls("process welcome"))?
        .skip_lifetime_validation()
        .build()
        .map_err(mls("process welcome"))?;
    if staged.group_context().group_id().as_slice() != expected_group_id {
        return Err(err("wrong_group", "welcome for another group"));
    }
    let signer = leaf_info(staged.welcome_sender().map_err(mls("welcome sender"))?)
        .map_err(rule)?
        .binding
        .device_id;
    let group = staged.into_group(&provider).map_err(mls("join group"))?;
    check_group(group.public_group()).map_err(rule)?;
    // From the inviting device, or (the inviter is a member who asked the admins) from
    // an admin device while this device's own leaf names the inviter as added-by.
    let own = group
        .own_leaf_node()
        .map(leaf_info)
        .transpose()
        .map_err(rule)?
        .ok_or(err("mls_failed", "no own leaf"))?;
    let admins = admins_of(group.extensions()).map_err(rule)?;
    let by_inviter = signer == expected_inviter;
    let by_admin_for_inviter = admins.contains(&signer) && own.person.added_by == expected_inviter;
    if !(by_inviter || by_admin_for_inviter) {
        return Err(err("wrong_sender", "welcome not from the inviting device"));
    }
    // OpenMLS deleted the used key package; the storage now holds the group.
    save(&provider, mls_key, expected_group_id)
}

/// Encrypts an application message.
pub fn encrypt(
    state: &[u8],
    identity: &MlsIdentity,
    mls_key: &[u8],
    group_id: &[u8],
    plaintext: &[u8],
) -> R<(Vec<u8>, Vec<u8>)> {
    let (provider, mut group) = load(state, mls_key, group_id)?;
    let message = group
        .create_message(&provider, identity, plaintext)
        .map_err(mls("encrypt"))?;
    Ok((save(&provider, mls_key, group_id)?, out_bytes(&message)?))
}

/// What an incoming message was.
#[derive(Debug, PartialEq, Eq)]
pub enum Incoming {
    /// An application message.
    Application {
        /// Sender leaf index.
        sender: u32,
        /// Sender device id.
        device_id: String,
        /// Sender person id; `None` when the sending device is no longer in the
        /// group (a late message from an earlier epoch).
        person_id: Option<[u8; PERSON_ID_LENGTH]>,
        /// The plaintext.
        plaintext: Vec<u8>,
    },
    /// A commit, checked and merged.
    Commit {
        /// The new epoch.
        epoch: u64,
        /// True when this device was removed.
        removed_self: bool,
        /// What the commit did (for notices).
        summary: CommitSummary,
    },
    /// A proposal (SelfRemove), stored for the next commit.
    Proposal,
}

/// Processes an incoming message; commits are checked against the rules before merging.
pub fn process(
    state: &[u8],
    mls_key: &[u8],
    group_id: &[u8],
    message: &[u8],
    revocations: &dyn Revocations,
) -> R<(Vec<u8>, Incoming)> {
    let (provider, mut group) = load(state, mls_key, group_id)?;
    let protocol: ProtocolMessage = message_in(message)?
        .try_into_protocol_message()
        .map_err(mls("not a protocol message"))?;
    let processed = group
        .process_message(&provider, protocol)
        .map_err(mls("process message"))?;
    let sender = processed.sender().clone();
    // The sender's credential in the epoch the message was sent in (a late message
    // may come from a leaf slot that was reused since).
    let credential = processed.credential().clone();
    let incoming = match processed.into_content() {
        ProcessedMessageContent::ApplicationMessage(app) => {
            let Sender::Member(index) = sender else {
                return Err(err("wrong_sender", "application message from a non-member"));
            };
            let binding: Binding = BasicCredential::try_from(credential)
                .ok()
                .and_then(|c| verify_binding(c.identity()))
                .ok_or(err("wrong_sender", "invalid sender credential"))?;
            let person_id = group
                .public_group()
                .leaf(index)
                .and_then(|l| leaf_info(l).ok())
                .filter(|l| l.binding == binding)
                .map(|l| l.person.person_id);
            Incoming::Application {
                sender: index.u32(),
                device_id: binding.device_id,
                person_id,
                plaintext: app.into_bytes(),
            }
        }
        ProcessedMessageContent::StagedCommitMessage(staged) => {
            covers_pending(
                group
                    .pending_proposals()
                    .map(|p| p.proposal_reference_ref().clone()),
                &staged,
            )?;
            let summary =
                check_commit(group.public_group(), &sender, &staged, revocations).map_err(rule)?;
            let removed_self = staged.self_removed();
            group
                .merge_staged_commit(&provider, *staged)
                .map_err(mls("merge commit"))?;
            Incoming::Commit {
                epoch: group.epoch().as_u64(),
                removed_self,
                summary,
            }
        }
        ProcessedMessageContent::ProposalMessage(proposal) => {
            match proposal.proposal() {
                Proposal::SelfRemove => {}
                Proposal::Remove(r) if Sender::Member(r.removed()) == *proposal.sender() => {}
                _ => {
                    return Err(err(
                        "rule_violation",
                        "only self-removal proposals by reference",
                    ))
                }
            }
            group
                .store_pending_proposal(provider.storage(), *proposal)
                .map_err(mls("store proposal"))?;
            Incoming::Proposal
        }
        _ => return Err(err("rule_violation", "unexpected message")),
    };
    Ok((save(&provider, mls_key, group_id)?, incoming))
}

/// Every stored by-reference proposal (a self-removal) must be in the commit: a member
/// who asked to leave must not stay in the group.
fn covers_pending(pending: impl Iterator<Item = ProposalRef>, staged: &StagedCommit) -> R<()> {
    let included: BTreeSet<ProposalRef> = staged
        .queued_proposals()
        .filter(|q| q.proposal_or_ref_type() == ProposalOrRefType::Reference)
        .map(|q| q.proposal_reference_ref().clone())
        .collect();
    for r in pending {
        if !included.contains(&r) {
            return Err(err(
                "rule_violation",
                "the commit leaves out a pending self-removal",
            ));
        }
    }
    Ok(())
}

/// Proposes to leave (a SelfRemove by reference); another member commits it.
pub fn self_remove(
    state: &[u8],
    identity: &MlsIdentity,
    mls_key: &[u8],
    group_id: &[u8],
) -> R<(Vec<u8>, Vec<u8>)> {
    let (provider, mut group) = load(state, mls_key, group_id)?;
    let proposal = group
        .leave_group_via_self_remove(&provider, identity)
        .map_err(mls("self remove"))?;
    Ok((save(&provider, mls_key, group_id)?, out_bytes(&proposal)?))
}

/// The GroupInfo of the current epoch (for the relay, and for resyncs).
pub fn group_info(
    state: &[u8],
    identity: &MlsIdentity,
    mls_key: &[u8],
    group_id: &[u8],
) -> R<Vec<u8>> {
    let (provider, group) = load(state, mls_key, group_id)?;
    group_info_out(&group, &provider, identity)
}

/// Resyncs from a GroupInfo with an external commit that replaces this device's own old
/// leaf (OpenMLS removes the leaf with the same MLS signature key, so a device replaces
/// its MLS key only by updating its leaf in every group first). `person` is the device's
/// own `collab_person` in this group, which the caller keeps (the rules require it to be
/// unchanged). `min_epoch` is the last epoch the device knew: an older GroupInfo is
/// refused (a relay replaying an old tree). Unlike [`commit`], the returned state already
/// has the commit merged: when the relay refuses it, the device resyncs again.
///
/// Remaining trust: the device cannot tell a current GroupInfo from one a malicious relay
/// and a member forged together; the relay checked it against its public state, and the
/// other members reject a resync that breaks the rules.
pub fn resync(
    identity: &MlsIdentity,
    mls_key: &[u8],
    group_id: &[u8],
    group_info: &[u8],
    person: &Person,
    min_epoch: u64,
) -> R<CommitOut> {
    check_group_id(group_id)?;
    let MlsMessageBodyIn::GroupInfo(info) = message_in(group_info)?.extract() else {
        return Err(err("invalid_input", "not a group info"));
    };
    if info.group_id().as_slice() != group_id {
        return Err(err("wrong_group", "group info of another group"));
    }
    if info.epoch().as_u64() < min_epoch {
        return Err(err(
            "wrong_group",
            "group info older than the last known epoch",
        ));
    }
    let provider = CollabProvider::default();
    let (mut group, bundle) = MlsGroup::external_commit_builder()
        .with_config(join_config())
        // Leaf lifetimes were checked when each leaf was added (see join_from_welcome).
        .skip_lifetime_validation()
        .build_group(&provider, info, identity.credential())
        .map_err(mls("external commit"))?
        .leaf_node_parameters(
            LeafNodeParameters::builder()
                .with_capabilities(capabilities())
                .with_extensions(
                    Extensions::single(person_extension(person).map_err(rule)?)
                        .map_err(mls("leaf extensions"))?,
                )
                .build(),
        )
        .load_psks(provider.storage())
        .map_err(mls("load psks"))?
        .build(provider.rand(), provider.crypto(), identity, |_| true)
        .map_err(mls("build external commit"))?
        .finalize(&provider)
        .map_err(mls("finalize external commit"))?;
    let (commit, _, _) = bundle.into_messages();
    if group.pending_commit().is_some() {
        group
            .merge_pending_commit(&provider)
            .map_err(mls("merge external commit"))?;
    }
    check_group(group.public_group()).map_err(rule)?;
    let state_out = save(&provider, mls_key, group_id)?;
    let group_info = group_info_out(&group, &provider, identity)?;
    Ok(CommitOut {
        state: state_out,
        commit: out_bytes(&commit)?,
        welcome: None,
        group_info,
        added: vec![],
    })
}

/// A member as collab sees it.
#[derive(Debug, PartialEq, Eq)]
pub struct MemberInfo {
    /// Leaf index.
    pub index: u32,
    /// Device id.
    pub device_id: String,
    /// Person id.
    pub person_id: [u8; PERSON_ID_LENGTH],
    /// Who added the device.
    pub added_by: String,
    /// Whether the device is an admin.
    pub admin: bool,
}

/// The members of a group and the epoch.
pub fn members(state: &[u8], mls_key: &[u8], group_id: &[u8]) -> R<(u64, Vec<MemberInfo>)> {
    let (_, group) = load(state, mls_key, group_id)?;
    let admins = admins_of(group.extensions()).map_err(rule)?;
    let leaves = tree_leaves(group.public_group()).map_err(rule)?;
    let list = leaves
        .into_iter()
        .map(|(index, l)| MemberInfo {
            index,
            admin: admins.contains(&l.binding.device_id),
            device_id: l.binding.device_id,
            person_id: l.person.person_id,
            added_by: l.person.added_by,
        })
        .collect();
    Ok((group.epoch().as_u64(), list))
}

// ---- relay: the public group

/// The relay's view of a group: its public state (no secrets; stored unencrypted).
#[derive(Debug)]
pub struct PublicOut {
    /// The serialized public state.
    pub state: Vec<u8>,
    /// The epoch.
    pub epoch: u64,
    /// Device ids in the roster after the change.
    pub devices: Vec<String>,
    /// The committing device (a commit), or the proposing device (a proposal).
    pub sender: Option<String>,
    /// Devices added as own devices of their person (a commit).
    pub own_adds: Vec<String>,
}

fn public_load(state: &[u8], group_id: &[u8]) -> R<(CollabProvider, PublicGroup)> {
    check_group_id(group_id)?;
    let storage =
        deserialize_storage(state).ok_or(err("state_failed", "malformed public state"))?;
    let provider = CollabProvider::with_storage(storage);
    let group = PublicGroup::load(provider.storage(), &GroupId::from_slice(group_id))
        .map_err(mls("load public group"))?
        .ok_or(err("wrong_group", "no such public group"))?;
    Ok((provider, group))
}

fn public_out(provider: &CollabProvider, group: &PublicGroup) -> R<PublicOut> {
    let leaves = tree_leaves(group).map_err(rule)?;
    Ok(PublicOut {
        state: serialize_storage(&provider.storage).to_vec(),
        epoch: group.group_context().epoch().as_u64(),
        devices: leaves.into_values().map(|l| l.binding.device_id).collect(),
        sender: None,
        own_adds: Vec::new(),
    })
}

/// Starts tracking a group from its creator's GroupInfo (epoch 0, one member).
pub fn public_create(group_id: &[u8], group_info: &[u8]) -> R<PublicOut> {
    check_group_id(group_id)?;
    let provider = CollabProvider::default();
    let MlsMessageBodyIn::GroupInfo(info) = message_in(group_info)?.extract() else {
        return Err(err("invalid_input", "not a group info"));
    };
    if info.group_id().as_slice() != group_id {
        return Err(err("wrong_group", "group info of another group"));
    }
    let tree = info
        .extensions()
        .ratchet_tree()
        .ok_or(err("invalid_input", "no ratchet tree"))?
        .ratchet_tree()
        .clone();
    let (group, _) = PublicGroup::from_external(
        provider.crypto(),
        &provider.storage,
        tree,
        info,
        ProposalStore::new(),
    )
    .map_err(mls("group info"))?;
    check_group(&group).map_err(rule)?;
    if group.group_context().epoch().as_u64() != 0 || group.members().count() != 1 {
        return Err(err(
            "rule_violation",
            "a new group starts with its creator alone",
        ));
    }
    public_out(&provider, &group)
}

/// Checks a commit against the relay's public state and the rules, and applies it.
pub fn public_commit(
    state: &[u8],
    group_id: &[u8],
    commit: &[u8],
    revocations: &dyn Revocations,
) -> R<PublicOut> {
    let (provider, mut group) = public_load(state, group_id)?;
    let protocol: ProtocolMessage = message_in(commit)?
        .try_into_protocol_message()
        .map_err(mls("not a protocol message"))?;
    let processed = group
        .process_message(provider.crypto(), protocol)
        .map_err(mls("process commit"))?;
    let sender = processed.sender().clone();
    let ProcessedMessageContent::StagedCommitMessage(staged) = processed.into_content() else {
        return Err(err("invalid_input", "not a commit"));
    };
    let stored = group
        .queued_proposals(provider.storage())
        .map_err(mls("load proposals"))?;
    covers_pending(stored.into_iter().map(|(r, _)| r), &staged)?;
    let summary = check_commit(&group, &sender, &staged, revocations).map_err(rule)?;
    group
        .merge_commit(provider.storage(), *staged)
        .map_err(mls("merge commit"))?;
    let mut out = public_out(&provider, &group)?;
    out.sender = summary.committer;
    out.own_adds = summary.own_adds;
    Ok(out)
}

/// Accepts a by-reference proposal: only a member's SelfRemove (or Remove of its own
/// leaf). The relay stores it so it can check the commit that includes it.
pub fn public_proposal(state: &[u8], group_id: &[u8], proposal: &[u8]) -> R<(Vec<u8>, String)> {
    let (provider, mut group) = public_load(state, group_id)?;
    let protocol: ProtocolMessage = message_in(proposal)?
        .try_into_protocol_message()
        .map_err(mls("not a protocol message"))?;
    let processed = group
        .process_message(provider.crypto(), protocol)
        .map_err(mls("process proposal"))?;
    let ProcessedMessageContent::ProposalMessage(queued) = processed.into_content() else {
        return Err(err("invalid_input", "not a proposal"));
    };
    let proposer = match (queued.proposal(), queued.sender()) {
        (Proposal::SelfRemove, Sender::Member(s)) => *s,
        (Proposal::Remove(r), Sender::Member(s)) if r.removed() == *s => *s,
        _ => {
            return Err(err(
                "rule_violation",
                "only self-removal proposals by reference",
            ))
        }
    };
    let device = leaf_info(
        group
            .leaf(proposer)
            .ok_or(err("wrong_sender", "unknown leaf"))?,
    )
    .map_err(rule)?
    .binding
    .device_id;
    group
        .add_proposal(provider.storage(), *queued)
        .map_err(mls("store proposal"))?;
    Ok((serialize_storage(&provider.storage).to_vec(), device))
}

/// Checks that a GroupInfo matches the relay's public state (same group, epoch and tree),
/// so members can resync from it.
pub fn public_check_group_info(state: &[u8], group_id: &[u8], group_info: &[u8]) -> R<()> {
    let (provider, group) = public_load(state, group_id)?;
    let MlsMessageBodyIn::GroupInfo(info) = message_in(group_info)?.extract() else {
        return Err(err("invalid_input", "not a group info"));
    };
    // Same group context as the relay's state: same group, epoch, tree hash (which
    // binds the embedded ratchet tree, checked by every device that uses it) and
    // transcript. The tree is not rebuilt here (OpenMLS would check every leaf's
    // lifetime; leaves keep their key package's lifetime until updated).
    if info.group_context() != group.group_context() {
        return Err(err("rule_violation", "group info does not match the group"));
    }
    if info.extensions().ratchet_tree().is_none() || info.extensions().external_pub().is_none() {
        return Err(err(
            "rule_violation",
            "group info without ratchet tree or external_pub",
        ));
    }
    // Signed by a current member.
    let signed = group.members().any(|m| {
        let key = OpenMlsSignaturePublicKey::from_signature_key(
            m.signature_key.clone().into(),
            SignatureScheme::ED25519,
        );
        info.clone().verify(provider.crypto(), &key).is_ok()
    });
    if !signed {
        return Err(err("rule_violation", "group info not signed by a member"));
    }
    Ok(())
}

/// TEST ONLY: what a malicious client can send. Builds a commit like [`commit`] but
/// without the rule check, optionally with a new leaf for the committer carrying
/// `new_person` (a person change) and as an external commit from a device that is not in
/// the group when `group_info` is given.
#[cfg(test)]
pub(crate) fn commit_unchecked(
    state: Option<&[u8]>,
    identity: &MlsIdentity,
    mls_key: &[u8],
    group_id: &[u8],
    changes: &Changes,
    new_person: Option<&Person>,
    group_info: Option<&[u8]>,
) -> R<Vec<u8>> {
    if let Some(info) = group_info {
        let provider = CollabProvider::default();
        let MlsMessageBodyIn::GroupInfo(info) = message_in(info)?.extract() else {
            return Err(err("invalid_input", "not a group info"));
        };
        let person = new_person.ok_or(err("invalid_input", "person"))?;
        let (_, bundle) = MlsGroup::external_commit_builder()
            .with_config(join_config())
            .build_group(&provider, info, identity.credential())
            .map_err(mls("external commit"))?
            .leaf_node_parameters(
                LeafNodeParameters::builder()
                    .with_capabilities(capabilities())
                    .with_extensions(
                        Extensions::single(person_extension(person).map_err(rule)?)
                            .map_err(mls("ext"))?,
                    )
                    .build(),
            )
            .load_psks(provider.storage())
            .map_err(mls("load psks"))?
            .build(provider.rand(), provider.crypto(), identity, |_| true)
            .map_err(mls("build"))?
            .finalize(&provider)
            .map_err(mls("finalize"))?;
        return out_bytes(&bundle.into_commit());
    }
    let (provider, mut group) = load(
        state.ok_or(err("invalid_input", "state"))?,
        mls_key,
        group_id,
    )?;
    let mut kps = Vec::new();
    for kp in &changes.adds {
        let MlsMessageBodyIn::KeyPackage(kp) = message_in(kp)?.extract() else {
            return Err(err("invalid_input", "not a key package"));
        };
        kps.push(
            kp.validate(provider.crypto(), ProtocolVersion::Mls10)
                .map_err(mls("kp"))?,
        );
    }
    let mut builder = group
        .commit_builder()
        .propose_adds(kps)
        .propose_removals(changes.removes.iter().map(|i| LeafNodeIndex::new(*i)));
    if let Some(admins) = &changes.admins {
        let gce = Extensions::from_vec(vec![
            admins_extension(admins).map_err(rule)?,
            required_capabilities(),
        ])
        .map_err(mls("gce"))?;
        builder = builder
            .propose_group_context_extensions(gce)
            .map_err(mls("gce"))?;
    }
    if let Some(person) = new_person {
        builder = builder.force_self_update(true).leaf_node_parameters(
            LeafNodeParameters::builder()
                .with_extensions(
                    Extensions::single(person_extension(person).map_err(rule)?)
                        .map_err(mls("ext"))?,
                )
                .build(),
        );
    }
    let bundle = builder
        .load_psks(provider.storage())
        .map_err(mls("load psks"))?
        .build(provider.rand(), provider.crypto(), identity, |_| true)
        .map_err(mls("build"))?
        .stage_commit(&provider)
        .map_err(mls("stage"))?;
    out_bytes(&bundle.into_commit())
}
