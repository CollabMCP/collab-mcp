//! WebAssembly exports of the MLS module (`spec/groups.md`). Wrapped by
//! `packages/crypto/src/mls.ts`. Lists of byte strings cross the boundary length-prefixed
//! (`len (4, big-endian) || bytes`)*, decoded strictly here.

use std::collections::BTreeSet;

use wasm_bindgen::prelude::*;

use crate::mls::binding::verify_binding;
use crate::mls::group::{self, Changes, CommitOut, Incoming, MlsError, MlsIdentity, PublicOut};
use crate::mls::rules::{Person, Revocations, PERSON_ID_LENGTH};
use crate::wasm::{error_value, guarded, DeviceKeysHandle};

fn mls_error(e: MlsError) -> JsValue {
    error_value(e.code, e.message)
}

fn invalid(message: &'static str) -> JsValue {
    error_value("invalid_input", message)
}

fn person_id(bytes: &[u8]) -> Result<[u8; PERSON_ID_LENGTH], JsValue> {
    bytes
        .try_into()
        .map_err(|_| invalid("personId must be 16 bytes"))
}

fn split(list: &[u8]) -> Result<Vec<Vec<u8>>, JsValue> {
    let mut out = Vec::new();
    let mut rest = list;
    while !rest.is_empty() {
        let (len, r) = rest.split_at_checked(4).ok_or(invalid("malformed list"))?;
        let len = u32::from_be_bytes(len.try_into().expect("4 bytes")) as usize;
        let (item, r) = r.split_at_checked(len).ok_or(invalid("malformed list"))?;
        out.push(item.to_vec());
        rest = r;
    }
    Ok(out)
}

struct Revoked(BTreeSet<String>);

impl Revocations for Revoked {
    fn is_revoked(&self, device_id: &str) -> bool {
        self.0.contains(device_id)
    }
}

/// The device's MLS identity (signature key and binding). Opaque; freed by `free()`.
#[wasm_bindgen]
pub struct MlsIdentityHandle(Box<MlsIdentity>);

#[wasm_bindgen]
impl MlsIdentityHandle {
    /// The signed binding.
    pub fn binding(&self) -> Vec<u8> {
        self.0.binding().to_vec()
    }

    /// The device id.
    #[wasm_bindgen(js_name = deviceId)]
    pub fn device_id(&self) -> String {
        self.0.device_id().to_owned()
    }
}

/// A new MLS identity of `keys`.
#[wasm_bindgen(js_name = mlsIdentityGenerate)]
pub fn mls_identity_generate(
    keys: &DeviceKeysHandle,
    created_ms: f64,
) -> Result<MlsIdentityHandle, JsValue> {
    if !(0.0..=281_474_976_710_655.0).contains(&created_ms) || created_ms.fract() != 0.0 {
        return Err(invalid("createdMs out of range"));
    }
    guarded(|| {
        MlsIdentity::generate(&keys.0, created_ms as u64).map(|i| MlsIdentityHandle(Box::new(i)))
    })
    .map_err(mls_error)
}

/// Relay-independent check of a key package: `[deviceId, personIdHex, addedBy]`.
#[wasm_bindgen(js_name = mlsInspectKeyPackage)]
pub fn mls_inspect_key_package(key_package: &[u8]) -> Result<Vec<String>, JsValue> {
    guarded(|| group::inspect_key_package(key_package))
        .map(|info| {
            vec![
                info.binding.device_id,
                info.person
                    .person_id
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect(),
                info.person.added_by,
            ]
        })
        .map_err(mls_error)
}

/// The MLS key derived from the keychain root secret.
#[wasm_bindgen(js_name = mlsKeyFromRoot)]
pub fn mls_key_from_root(root: &[u8]) -> Result<Vec<u8>, JsValue> {
    super::state::mls_key_from_root(root)
        .map(|k| k.to_vec())
        .map_err(|_| invalid("root must be 32 bytes"))
}

/// Encrypts an identity under the MLS key.
#[wasm_bindgen(js_name = mlsIdentityWrap)]
pub fn mls_identity_wrap(identity: &MlsIdentityHandle, mls_key: &[u8]) -> Result<Vec<u8>, JsValue> {
    guarded(|| identity.0.wrap(mls_key)).map_err(mls_error)
}

/// Decrypts an identity of `keys`.
#[wasm_bindgen(js_name = mlsIdentityUnwrap)]
pub fn mls_identity_unwrap(
    blob: &[u8],
    mls_key: &[u8],
    keys: &DeviceKeysHandle,
) -> Result<MlsIdentityHandle, JsValue> {
    guarded(|| MlsIdentity::unwrap(blob, mls_key, &keys.0).map(|i| MlsIdentityHandle(Box::new(i))))
        .map_err(mls_error)
}

/// A verified binding.
#[wasm_bindgen]
pub struct MlsBinding {
    device_id: String,
    signing_public_key: Vec<u8>,
    encryption_public_key: Vec<u8>,
    mls_signature_public_key: Vec<u8>,
    created_ms: f64,
}

#[wasm_bindgen]
impl MlsBinding {
    /// Device id.
    #[wasm_bindgen(getter, js_name = deviceId)]
    pub fn device_id(&self) -> String {
        self.device_id.clone()
    }
    /// Device signing key.
    #[wasm_bindgen(getter, js_name = signingPublicKey)]
    pub fn signing_public_key(&self) -> Vec<u8> {
        self.signing_public_key.clone()
    }
    /// Device encryption key.
    #[wasm_bindgen(getter, js_name = encryptionPublicKey)]
    pub fn encryption_public_key(&self) -> Vec<u8> {
        self.encryption_public_key.clone()
    }
    /// MLS signature key.
    #[wasm_bindgen(getter, js_name = mlsSignaturePublicKey)]
    pub fn mls_signature_public_key(&self) -> Vec<u8> {
        self.mls_signature_public_key.clone()
    }
    /// Creation time (Unix ms).
    #[wasm_bindgen(getter, js_name = createdMs)]
    pub fn created_ms(&self) -> f64 {
        self.created_ms
    }
}

/// Verifies a binding; `undefined` when invalid.
#[wasm_bindgen(js_name = mlsVerifyBinding)]
pub fn mls_verify_binding(signed: &[u8]) -> Option<MlsBinding> {
    verify_binding(signed).map(|b| MlsBinding {
        device_id: b.device_id,
        signing_public_key: b.signing_public_key.to_vec(),
        encryption_public_key: b.encryption_public_key.to_vec(),
        mls_signature_public_key: b.mls_signature_public_key.to_vec(),
        created_ms: b.created_ms as f64,
    })
}

/// Creates a group; returns its state.
#[wasm_bindgen(js_name = mlsCreateGroup)]
pub fn mls_create_group(
    identity: &MlsIdentityHandle,
    mls_key: &[u8],
    group_id: &[u8],
    person: &[u8],
) -> Result<Vec<u8>, JsValue> {
    let person = person_id(person)?;
    guarded(|| group::create_group(&identity.0, mls_key, group_id, person)).map_err(mls_error)
}

/// A key package and its pending-join state.
#[wasm_bindgen]
pub struct MlsKeyPackage {
    key_package: Vec<u8>,
    pending: Vec<u8>,
}

#[wasm_bindgen]
impl MlsKeyPackage {
    /// The key package (`MlsMessage`).
    #[wasm_bindgen(getter, js_name = keyPackage)]
    pub fn key_package(&self) -> Vec<u8> {
        self.key_package.clone()
    }
    /// The pending-join state.
    #[wasm_bindgen(getter)]
    pub fn pending(&self) -> Vec<u8> {
        self.pending.clone()
    }
}

/// A fresh key package for one join.
#[wasm_bindgen(js_name = mlsCreateKeyPackage)]
pub fn mls_create_key_package(
    identity: &MlsIdentityHandle,
    mls_key: &[u8],
    pending_id: &[u8],
    person: &[u8],
    added_by: &str,
) -> Result<MlsKeyPackage, JsValue> {
    let person = Person {
        person_id: person_id(person)?,
        added_by: added_by.to_owned(),
    };
    guarded(|| group::create_key_package(&identity.0, mls_key, pending_id, &person))
        .map(|o| MlsKeyPackage {
            key_package: o.key_package,
            pending: o.pending,
        })
        .map_err(mls_error)
}

/// The output of a commit or a resync.
#[wasm_bindgen]
pub struct MlsCommit {
    state: Vec<u8>,
    commit: Vec<u8>,
    welcome: Option<Vec<u8>>,
    group_info: Vec<u8>,
    added: Vec<String>,
}

impl From<CommitOut> for MlsCommit {
    fn from(o: CommitOut) -> Self {
        Self {
            state: o.state,
            commit: o.commit,
            welcome: o.welcome,
            group_info: o.group_info,
            added: o.added,
        }
    }
}

#[wasm_bindgen]
impl MlsCommit {
    /// The new state.
    #[wasm_bindgen(getter)]
    pub fn state(&self) -> Vec<u8> {
        self.state.clone()
    }
    /// The commit.
    #[wasm_bindgen(getter)]
    pub fn commit(&self) -> Vec<u8> {
        self.commit.clone()
    }
    /// The Welcome, if devices were added.
    #[wasm_bindgen(getter)]
    pub fn welcome(&self) -> Option<Vec<u8>> {
        self.welcome.clone()
    }
    /// The GroupInfo of the new epoch.
    #[wasm_bindgen(getter, js_name = groupInfo)]
    pub fn group_info(&self) -> Vec<u8> {
        self.group_info.clone()
    }
    /// Device ids added.
    #[wasm_bindgen(getter)]
    pub fn added(&self) -> Vec<String> {
        self.added.clone()
    }
}

/// Builds and checks a commit (pending until merged).
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen(js_name = mlsCommit)]
pub fn mls_commit(
    state: &[u8],
    identity: &MlsIdentityHandle,
    mls_key: &[u8],
    group_id: &[u8],
    adds: &[u8],
    removes: Vec<u32>,
    admins: Option<Vec<String>>,
    revoked: Vec<String>,
) -> Result<MlsCommit, JsValue> {
    let changes = Changes {
        adds: split(adds)?,
        removes,
        admins: admins.map(|a| a.into_iter().collect()),
    };
    let revoked = Revoked(revoked.into_iter().collect());
    guarded(|| group::commit(state, &identity.0, mls_key, group_id, &changes, &revoked))
        .map(MlsCommit::from)
        .map_err(mls_error)
}

/// Merges the pending commit.
#[wasm_bindgen(js_name = mlsMergePending)]
pub fn mls_merge_pending(
    state: &[u8],
    mls_key: &[u8],
    group_id: &[u8],
) -> Result<Vec<u8>, JsValue> {
    guarded(|| group::merge_pending(state, mls_key, group_id)).map_err(mls_error)
}

/// Drops the pending commit.
#[wasm_bindgen(js_name = mlsClearPending)]
pub fn mls_clear_pending(
    state: &[u8],
    mls_key: &[u8],
    group_id: &[u8],
) -> Result<Vec<u8>, JsValue> {
    guarded(|| group::clear_pending(state, mls_key, group_id)).map_err(mls_error)
}

/// Joins from a Welcome.
#[wasm_bindgen(js_name = mlsJoinFromWelcome)]
pub fn mls_join_from_welcome(
    pending: &[u8],
    mls_key: &[u8],
    pending_id: &[u8],
    welcome: &[u8],
    group_id: &[u8],
    inviter: &str,
) -> Result<Vec<u8>, JsValue> {
    guarded(|| group::join_from_welcome(pending, mls_key, pending_id, welcome, group_id, inviter))
        .map_err(mls_error)
}

/// A new state with a message.
#[wasm_bindgen]
pub struct MlsStateMessage {
    state: Vec<u8>,
    message: Vec<u8>,
}

#[wasm_bindgen]
impl MlsStateMessage {
    /// The new state.
    #[wasm_bindgen(getter)]
    pub fn state(&self) -> Vec<u8> {
        self.state.clone()
    }
    /// The message.
    #[wasm_bindgen(getter)]
    pub fn message(&self) -> Vec<u8> {
        self.message.clone()
    }
}

/// Encrypts an application message.
#[wasm_bindgen(js_name = mlsEncrypt)]
pub fn mls_encrypt(
    state: &[u8],
    identity: &MlsIdentityHandle,
    mls_key: &[u8],
    group_id: &[u8],
    plaintext: &[u8],
) -> Result<MlsStateMessage, JsValue> {
    guarded(|| group::encrypt(state, &identity.0, mls_key, group_id, plaintext))
        .map(|(state, message)| MlsStateMessage { state, message })
        .map_err(mls_error)
}

/// Proposes to leave.
#[wasm_bindgen(js_name = mlsSelfRemove)]
pub fn mls_self_remove(
    state: &[u8],
    identity: &MlsIdentityHandle,
    mls_key: &[u8],
    group_id: &[u8],
) -> Result<MlsStateMessage, JsValue> {
    guarded(|| group::self_remove(state, &identity.0, mls_key, group_id))
        .map(|(state, message)| MlsStateMessage { state, message })
        .map_err(mls_error)
}

/// What an incoming message was.
#[wasm_bindgen]
pub struct MlsIncoming {
    state: Vec<u8>,
    kind: String,
    sender: u32,
    device_id: String,
    person_id: Option<Vec<u8>>,
    plaintext: Vec<u8>,
    epoch: f64,
    removed_self: bool,
    committer: Option<String>,
    added: Vec<String>,
    removed: Vec<String>,
    admins: Option<Vec<String>>,
}

#[wasm_bindgen]
impl MlsIncoming {
    /// The new state.
    #[wasm_bindgen(getter)]
    pub fn state(&self) -> Vec<u8> {
        self.state.clone()
    }
    /// `application`, `commit` or `proposal`.
    #[wasm_bindgen(getter)]
    pub fn kind(&self) -> String {
        self.kind.clone()
    }
    /// Sender leaf (application).
    #[wasm_bindgen(getter)]
    pub fn sender(&self) -> u32 {
        self.sender
    }
    /// Sender device id (application).
    #[wasm_bindgen(getter, js_name = deviceId)]
    pub fn device_id(&self) -> String {
        self.device_id.clone()
    }
    /// Sender person id (application); undefined for a device no longer in the group.
    #[wasm_bindgen(getter, js_name = personId)]
    pub fn person_id(&self) -> Option<Vec<u8>> {
        self.person_id.clone()
    }
    /// Committing device (commit).
    #[wasm_bindgen(getter)]
    pub fn committer(&self) -> Option<String> {
        self.committer.clone()
    }
    /// Devices added (commit).
    #[wasm_bindgen(getter)]
    pub fn added(&self) -> Vec<String> {
        self.added.clone()
    }
    /// Devices removed (commit).
    #[wasm_bindgen(getter)]
    pub fn removed(&self) -> Vec<String> {
        self.removed.clone()
    }
    /// Admin devices after the commit, when it changed them (commit).
    #[wasm_bindgen(getter)]
    pub fn admins(&self) -> Option<Vec<String>> {
        self.admins.clone()
    }
    /// Plaintext (application).
    #[wasm_bindgen(getter)]
    pub fn plaintext(&self) -> Vec<u8> {
        self.plaintext.clone()
    }
    /// New epoch (commit).
    #[wasm_bindgen(getter)]
    pub fn epoch(&self) -> f64 {
        self.epoch
    }
    /// Whether this device was removed (commit).
    #[wasm_bindgen(getter, js_name = removedSelf)]
    pub fn removed_self(&self) -> bool {
        self.removed_self
    }
}

/// Processes an incoming message.
#[wasm_bindgen(js_name = mlsProcess)]
pub fn mls_process(
    state: &[u8],
    mls_key: &[u8],
    group_id: &[u8],
    message: &[u8],
    revoked: Vec<String>,
) -> Result<MlsIncoming, JsValue> {
    let revoked = Revoked(revoked.into_iter().collect());
    let (state, incoming) = guarded(|| group::process(state, mls_key, group_id, message, &revoked))
        .map_err(mls_error)?;
    let mut out = MlsIncoming {
        state,
        kind: String::new(),
        sender: 0,
        device_id: String::new(),
        person_id: None,
        plaintext: Vec::new(),
        epoch: 0.0,
        removed_self: false,
        committer: None,
        added: Vec::new(),
        removed: Vec::new(),
        admins: None,
    };
    match incoming {
        Incoming::Application {
            sender,
            device_id,
            person_id,
            plaintext,
        } => {
            out.kind = "application".into();
            out.sender = sender;
            out.device_id = device_id;
            out.person_id = person_id.map(|p| p.to_vec());
            out.plaintext = plaintext;
        }
        Incoming::Commit {
            epoch,
            removed_self,
            summary,
        } => {
            out.kind = "commit".into();
            out.epoch = epoch as f64;
            out.removed_self = removed_self;
            out.committer = summary.committer;
            out.added = summary.added;
            out.removed = summary.removed;
            out.admins = summary.admins.map(|a| a.into_iter().collect());
        }
        Incoming::Proposal => out.kind = "proposal".into(),
    }
    Ok(out)
}

/// The GroupInfo of the current epoch.
#[wasm_bindgen(js_name = mlsGroupInfo)]
pub fn mls_group_info(
    state: &[u8],
    identity: &MlsIdentityHandle,
    mls_key: &[u8],
    group_id: &[u8],
) -> Result<Vec<u8>, JsValue> {
    guarded(|| group::group_info(state, &identity.0, mls_key, group_id)).map_err(mls_error)
}

/// Resyncs from a GroupInfo (the returned state has the commit merged).
#[wasm_bindgen(js_name = mlsResync)]
pub fn mls_resync(
    identity: &MlsIdentityHandle,
    mls_key: &[u8],
    group_id: &[u8],
    group_info: &[u8],
    person: &[u8],
    added_by: &str,
    min_epoch: f64,
) -> Result<MlsCommit, JsValue> {
    if !(0.0..=9_007_199_254_740_991.0).contains(&min_epoch) || min_epoch.fract() != 0.0 {
        return Err(invalid("minEpoch out of range"));
    }
    let person = Person {
        person_id: person_id(person)?,
        added_by: added_by.to_owned(),
    };
    guarded(|| {
        group::resync(
            &identity.0,
            mls_key,
            group_id,
            group_info,
            &person,
            min_epoch as u64,
        )
    })
    .map(MlsCommit::from)
    .map_err(mls_error)
}

/// The members as JSON: `{"epoch": n, "members": [{"index", "deviceId", "personId"
/// (hex), "addedBy", "admin"}]}`. Values are ids and hex only.
#[wasm_bindgen(js_name = mlsMembers)]
pub fn mls_members(state: &[u8], mls_key: &[u8], group_id: &[u8]) -> Result<String, JsValue> {
    let (epoch, list) = guarded(|| group::members(state, mls_key, group_id)).map_err(mls_error)?;
    let items: Vec<String> = list
        .iter()
        .map(|m| {
            let person: String = m.person_id.iter().map(|b| format!("{b:02x}")).collect();
            format!(
                "{{\"index\":{},\"deviceId\":\"{}\",\"personId\":\"{}\",\"addedBy\":\"{}\",\"admin\":{}}}",
                m.index, m.device_id, person, m.added_by, m.admin
            )
        })
        .collect();
    Ok(format!(
        "{{\"epoch\":{epoch},\"members\":[{}]}}",
        items.join(",")
    ))
}

/// The relay's public state of a group.
#[wasm_bindgen]
pub struct MlsPublic {
    state: Vec<u8>,
    epoch: f64,
    devices: Vec<String>,
    sender: Option<String>,
    own_adds: Vec<String>,
}

impl From<PublicOut> for MlsPublic {
    fn from(o: PublicOut) -> Self {
        Self {
            state: o.state,
            epoch: o.epoch as f64,
            devices: o.devices,
            sender: o.sender,
            own_adds: o.own_adds,
        }
    }
}

#[wasm_bindgen]
impl MlsPublic {
    /// The public state.
    #[wasm_bindgen(getter)]
    pub fn state(&self) -> Vec<u8> {
        self.state.clone()
    }
    /// The epoch.
    #[wasm_bindgen(getter)]
    pub fn epoch(&self) -> f64 {
        self.epoch
    }
    /// Device ids in the roster.
    #[wasm_bindgen(getter)]
    pub fn devices(&self) -> Vec<String> {
        self.devices.clone()
    }
    /// The committing device (a commit).
    #[wasm_bindgen(getter)]
    pub fn sender(&self) -> Option<String> {
        self.sender.clone()
    }
    /// Devices added as own devices of their person (a commit).
    #[wasm_bindgen(getter, js_name = ownAdds)]
    pub fn own_adds(&self) -> Vec<String> {
        self.own_adds.clone()
    }
}

/// Relay: starts tracking a group from its creator's GroupInfo.
#[wasm_bindgen(js_name = mlsPublicCreate)]
pub fn mls_public_create(group_id: &[u8], group_info: &[u8]) -> Result<MlsPublic, JsValue> {
    group::public_create(group_id, group_info)
        .map(MlsPublic::from)
        .map_err(mls_error)
}

/// Relay: checks and applies a commit.
#[wasm_bindgen(js_name = mlsPublicCommit)]
pub fn mls_public_commit(
    state: &[u8],
    group_id: &[u8],
    commit: &[u8],
    revoked: Vec<String>,
) -> Result<MlsPublic, JsValue> {
    let revoked = Revoked(revoked.into_iter().collect());
    group::public_commit(state, group_id, commit, &revoked)
        .map(MlsPublic::from)
        .map_err(mls_error)
}

/// Relay: a stored self-removal proposal and its proposing device.
#[wasm_bindgen]
pub struct MlsPublicProposal {
    state: Vec<u8>,
    sender: String,
}

#[wasm_bindgen]
impl MlsPublicProposal {
    /// The new public state.
    #[wasm_bindgen(getter)]
    pub fn state(&self) -> Vec<u8> {
        self.state.clone()
    }
    /// The proposing device.
    #[wasm_bindgen(getter)]
    pub fn sender(&self) -> String {
        self.sender.clone()
    }
}

/// Relay: stores a self-removal proposal.
#[wasm_bindgen(js_name = mlsPublicProposal)]
pub fn mls_public_proposal(
    state: &[u8],
    group_id: &[u8],
    proposal: &[u8],
) -> Result<MlsPublicProposal, JsValue> {
    group::public_proposal(state, group_id, proposal)
        .map(|(state, sender)| MlsPublicProposal { state, sender })
        .map_err(mls_error)
}

/// Relay: checks a GroupInfo against the public state.
#[wasm_bindgen(js_name = mlsPublicCheckGroupInfo)]
pub fn mls_public_check_group_info(
    state: &[u8],
    group_id: &[u8],
    group_info: &[u8],
) -> Result<(), JsValue> {
    group::public_check_group_info(state, group_id, group_info).map_err(mls_error)
}
