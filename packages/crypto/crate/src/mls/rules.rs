//! collab's extensions and membership rules (`spec/groups.md`, "People and their devices"
//! and "Membership rules"). The same checks run in every client (before merging a commit)
//! and in the relay (on its `PublicGroup`, before accepting a commit).
//!
//! Extensions (private-use types):
//!
//! ```text
//! collab_admins (group context, 0xF0A1) = count (1) || (len (1) || device id)*
//! collab_person (leaf node,     0xF0A2) = person id (16) || len (1) || added-by device id
//! ```

use std::collections::{BTreeMap, BTreeSet};

use openmls::prelude::{
    BasicCredential, CredentialType, Extension, ExtensionType, Extensions, GroupContext, LeafNode,
    LeafNodeIndex, Proposal, ProposalOrRefType, ProposalType, PublicGroup,
    RequiredCapabilitiesExtension, Sender, StagedCommit, UnknownExtension,
};

use crate::mls::binding::{verify_binding, Binding};

/// Extension type of `collab_admins` (group context).
pub const COLLAB_ADMINS: u16 = 0xF0A1;
/// Extension type of `collab_person` (leaf node).
pub const COLLAB_PERSON: u16 = 0xF0A2;
/// Length of a person id.
pub const PERSON_ID_LENGTH: usize = 16;
/// Most devices per person in a group.
pub const MAX_DEVICES_PER_PERSON: usize = 10;
const MAX_ADMINS: usize = 255;
const DEVICE_ID_LENGTH: usize = 22;

/// Why a commit (or a joined group) breaks the rules. The relay answers `forbidden` and a
/// client rejects the commit; the reason is for logs and tests.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuleError(pub &'static str);

type Rule<T> = Result<T, RuleError>;

fn deny<T>(reason: &'static str) -> Rule<T> {
    Err(RuleError(reason))
}

fn valid_device_id(id: &str) -> bool {
    id.len() == DEVICE_ID_LENGTH
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `collab_person` of a leaf.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Person {
    /// The person id (16 random bytes).
    pub person_id: [u8; PERSON_ID_LENGTH],
    /// The device that added this leaf.
    pub added_by: String,
}

/// Encodes `collab_person`.
pub fn person_extension(person: &Person) -> Rule<Extension> {
    if !valid_device_id(&person.added_by) {
        return deny("invalid added-by device id");
    }
    let mut out = person.person_id.to_vec();
    out.push(person.added_by.len() as u8);
    out.extend_from_slice(person.added_by.as_bytes());
    Ok(Extension::Unknown(COLLAB_PERSON, UnknownExtension(out)))
}

fn decode_person(bytes: &[u8]) -> Option<Person> {
    let (id, rest) = bytes.split_at_checked(PERSON_ID_LENGTH)?;
    let (&len, rest) = rest.split_first()?;
    if rest.len() != usize::from(len) {
        return None;
    }
    let added_by = core::str::from_utf8(rest).ok()?.to_owned();
    if !valid_device_id(&added_by) {
        return None;
    }
    Some(Person {
        person_id: id.try_into().ok()?,
        added_by,
    })
}

/// Encodes `collab_admins`; device ids sorted and unique.
pub fn admins_extension(admins: &BTreeSet<String>) -> Rule<Extension> {
    if admins.is_empty() || admins.len() > MAX_ADMINS {
        return deny("admin count out of range");
    }
    let mut out = vec![admins.len() as u8];
    for id in admins {
        if !valid_device_id(id) {
            return deny("invalid admin device id");
        }
        out.push(id.len() as u8);
        out.extend_from_slice(id.as_bytes());
    }
    Ok(Extension::Unknown(COLLAB_ADMINS, UnknownExtension(out)))
}

fn decode_admins(bytes: &[u8]) -> Option<BTreeSet<String>> {
    let (&count, mut rest) = bytes.split_first()?;
    let mut out = BTreeSet::new();
    let mut last: Option<String> = None;
    for _ in 0..count {
        let (&len, r) = rest.split_first()?;
        let (id, r) = r.split_at_checked(usize::from(len))?;
        let id = core::str::from_utf8(id).ok()?.to_owned();
        // Strictly increasing: one canonical encoding.
        if !valid_device_id(&id) || last.as_ref().is_some_and(|l| *l >= id) {
            return None;
        }
        last = Some(id.clone());
        out.insert(id);
        rest = r;
    }
    if !rest.is_empty() || out.is_empty() {
        return None;
    }
    Some(out)
}

/// The admin devices of a group context.
pub fn admins_of(extensions: &Extensions<GroupContext>) -> Rule<BTreeSet<String>> {
    match extensions.unknown(COLLAB_ADMINS) {
        Some(UnknownExtension(bytes)) => {
            decode_admins(bytes).ok_or(RuleError("malformed collab_admins"))
        }
        None => deny("missing collab_admins"),
    }
}

/// A leaf as collab sees it: its verified binding and its person.
#[derive(Clone, Debug)]
pub struct LeafInfo {
    /// The verified binding (device keys and MLS signature key).
    pub binding: Binding,
    /// The leaf's `collab_person`.
    pub person: Person,
}

/// Checks a leaf: a verified binding as credential, whose MLS key is the leaf's signature
/// key, and a well-formed `collab_person`.
pub fn leaf_info(leaf: &LeafNode) -> Rule<LeafInfo> {
    let basic = BasicCredential::try_from(leaf.credential().clone())
        .map_err(|_| RuleError("credential is not basic"))?;
    let binding = verify_binding(basic.identity()).ok_or(RuleError("invalid binding"))?;
    if leaf.signature_key().as_slice() != binding.mls_signature_public_key.as_slice() {
        return deny("leaf signature key differs from the binding");
    }
    let person = match leaf.extensions().unknown(COLLAB_PERSON) {
        Some(UnknownExtension(bytes)) => {
            decode_person(bytes).ok_or(RuleError("malformed collab_person"))?
        }
        None => return deny("missing collab_person"),
    };
    Ok(LeafInfo { binding, person })
}

/// The leaves of a group, checked.
pub fn tree_leaves(group: &PublicGroup) -> Rule<BTreeMap<u32, LeafInfo>> {
    let mut out = BTreeMap::new();
    for member in group.members() {
        let leaf = group
            .leaf(member.index)
            .ok_or(RuleError("member without leaf"))?;
        out.insert(member.index.u32(), leaf_info(leaf)?);
    }
    Ok(out)
}

/// Checks a whole group state (a Welcome or a GroupInfo): every leaf valid, no device id
/// twice, people with at most `MAX_DEVICES_PER_PERSON` devices, admins present.
pub fn check_group(group: &PublicGroup) -> Rule<()> {
    let leaves = tree_leaves(group)?;
    let admins = check_context_extensions(group.group_context().extensions())?;
    check_invariants(&leaves, &admins)
}

fn check_invariants(leaves: &BTreeMap<u32, LeafInfo>, admins: &BTreeSet<String>) -> Rule<()> {
    let mut devices = BTreeSet::new();
    let mut per_person: BTreeMap<[u8; PERSON_ID_LENGTH], usize> = BTreeMap::new();
    for info in leaves.values() {
        if !devices.insert(info.binding.device_id.clone()) {
            return deny("a device is in the group twice");
        }
        let n = per_person.entry(info.person.person_id).or_default();
        *n += 1;
        if *n > MAX_DEVICES_PER_PERSON {
            return deny("too many devices for one person");
        }
    }
    if !leaves.is_empty() && !admins.iter().any(|a| devices.contains(a)) {
        return deny("no admin device left");
    }
    if admins.iter().any(|a| !devices.contains(a)) {
        return deny("an admin device is not in the group");
    }
    Ok(())
}

/// What the caller knows about devices besides the tree: which are revoked (from the
/// relay's group directory; the relay checks it itself).
pub trait Revocations {
    /// True when the device is revoked.
    fn is_revoked(&self, device_id: &str) -> bool;
}

/// No device is known to be revoked.
pub struct NoRevocations;

impl Revocations for NoRevocations {
    fn is_revoked(&self, _device_id: &str) -> bool {
        false
    }
}

/// The required capabilities every collab group has (in its group context).
pub fn required_capabilities() -> Extension {
    Extension::RequiredCapabilities(RequiredCapabilitiesExtension::new(
        &[
            ExtensionType::Unknown(COLLAB_ADMINS),
            ExtensionType::Unknown(COLLAB_PERSON),
        ],
        &[ProposalType::SelfRemove],
        &[CredentialType::Basic],
    ))
}

/// The group context extensions are exactly `collab_admins` and the required
/// capabilities above.
fn check_context_extensions(extensions: &Extensions<GroupContext>) -> Rule<BTreeSet<String>> {
    let admins = admins_of(extensions)?;
    let mut caps = false;
    for ext in extensions.iter() {
        match ext.extension_type() {
            ExtensionType::Unknown(COLLAB_ADMINS) => {}
            ExtensionType::RequiredCapabilities => {
                if *ext != required_capabilities() {
                    return deny("required capabilities changed");
                }
                caps = true;
            }
            _ => return deny("unexpected group context extension"),
        }
    }
    if !caps {
        return deny("missing required capabilities");
    }
    Ok(admins)
}

/// What a commit did, for notices: who committed, which devices it added and removed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CommitSummary {
    /// The committing device (for a resync, the resyncing device).
    pub committer: Option<String>,
    /// Devices added.
    pub added: Vec<String>,
    /// Devices removed (a resync's own old leaf is not listed).
    pub removed: Vec<String>,
    /// The admins after the commit, when it changed them.
    pub admins: Option<BTreeSet<String>>,
    /// Devices added as own devices of an existing person (the relay checks they are
    /// on the committer's account).
    pub own_adds: Vec<String>,
}

/// Checks a staged commit against the membership rules, given the group before the
/// commit. `Ok` means every client and the relay accept it; it returns what the
/// commit did.
pub fn check_commit(
    before: &PublicGroup,
    committer: &Sender,
    staged: &StagedCommit,
    revocations: &dyn Revocations,
) -> Rule<CommitSummary> {
    let leaves = tree_leaves(before)?;
    let admins = check_context_extensions(before.group_context().extensions())?;
    let leaf = |i: u32| leaves.get(&i).ok_or(RuleError("unknown leaf"));
    let is_admin = |i: u32| {
        leaves
            .get(&i)
            .is_some_and(|l| admins.contains(&l.binding.device_id))
    };

    // The committing leaf (absent for an external commit).
    let committer_index = match committer {
        Sender::Member(i) => Some(i.u32()),
        Sender::NewMemberCommit => None,
        _ => return deny("only members and resyncing devices commit"),
    };
    if let Some(i) = committer_index {
        leaf(i)?;
    }

    let mut removed: BTreeSet<u32> = BTreeSet::new();
    let mut added: Vec<LeafInfo> = Vec::new();
    let mut own_adds: Vec<String> = Vec::new();
    let mut new_admins: Option<BTreeSet<String>> = None;
    let mut revoked_admin_removed = false;

    for queued in staged.queued_proposals() {
        let by_reference = queued.proposal_or_ref_type() == ProposalOrRefType::Reference;
        let proposer = match queued.sender() {
            Sender::Member(i) => Some(i.u32()),
            Sender::NewMemberCommit => None,
            _ => return deny("external proposals are not accepted"),
        };
        if by_reference {
            // Only SelfRemove and a Remove of the sender's own leaf come by reference.
            match queued.proposal() {
                Proposal::SelfRemove => {}
                Proposal::Remove(r) if proposer == Some(r.removed().u32()) => {}
                _ => return deny("by-reference proposal not allowed"),
            }
        } else if proposer != committer_index {
            return deny("inline proposal from another sender");
        }
        match queued.proposal() {
            Proposal::SelfRemove => {
                let Some(p) = proposer else {
                    return deny("SelfRemove without a member");
                };
                leaf(p)?;
                removed.insert(p);
            }
            Proposal::Remove(r) => {
                let target = r.removed().u32();
                let t = leaf(target)?;
                if !by_reference {
                    match committer_index {
                        // Resync: the device removes its own old leaf (checked below).
                        None => {}
                        Some(c) => {
                            let me = leaf(c)?;
                            let revoked = revocations.is_revoked(&t.binding.device_id);
                            let target_admin = admins.contains(&t.binding.device_id);
                            let same_person = me.person.person_id == t.person.person_id;
                            if revoked && target_admin && !is_admin(c) {
                                // Only the successor (checked below).
                                revoked_admin_removed = true;
                            } else if !(is_admin(c) || same_person || (revoked && !target_admin)) {
                                return deny("not allowed to remove this leaf");
                            }
                        }
                    }
                }
                removed.insert(target);
            }
            Proposal::Add(a) => {
                let Some(c) = committer_index else {
                    return deny("an external commit cannot add");
                };
                let info = leaf_info(a.key_package().leaf_node())?;
                let me = leaf(c)?;
                // Added by the committer, or (a member's request) by a member device
                // whose invitation an admin commits.
                let vouched = info.person.added_by != me.binding.device_id;
                if vouched
                    && !(is_admin(c)
                        && leaves
                            .values()
                            .any(|l| l.binding.device_id == info.person.added_by))
                {
                    return deny("added-by is not the committer");
                }
                let in_tree = leaves
                    .values()
                    .any(|l| l.person.person_id == info.person.person_id);
                if in_tree {
                    // An own device: only a device of that person adds it.
                    if me.person.person_id != info.person.person_id {
                        return deny("only the person adds their own devices");
                    }
                    own_adds.push(info.binding.device_id.clone());
                } else if !is_admin(c) {
                    // A new person (several devices of one new person may come in
                    // the same commit): only an admin.
                    return deny("only an admin adds a new person");
                }
                added.push(info);
            }
            Proposal::GroupContextExtensions(g) => {
                if committer_index.is_none() {
                    return deny("an external commit cannot change the group");
                }
                new_admins = Some(check_context_extensions(g.extensions())?);
            }
            // An external commit (resync) always carries ExternalInit, inline.
            Proposal::ExternalInit(_) if committer_index.is_none() => {}
            _ => return deny("proposal type not allowed"),
        }
    }

    // The committer's new leaf (path update): same device, same person.
    let path_leaf = staged.update_path_leaf_node().map(leaf_info).transpose()?;
    match (committer_index, &path_leaf) {
        (Some(c), Some(info)) => {
            let old = leaf(c)?;
            if info.binding.signing_public_key != old.binding.signing_public_key
                || info.person != old.person
            {
                return deny("a leaf update changes the device or the person");
            }
        }
        (Some(_), None) => {}
        (None, Some(info)) => {
            // Resync: exactly one removed leaf, with the same device and person.
            let mut it = removed.iter();
            let (Some(old), None) = (it.next(), it.next()) else {
                return deny("a resync replaces exactly one own leaf");
            };
            let old = leaf(*old)?;
            if info.binding.signing_public_key != old.binding.signing_public_key
                || info.person != old.person
            {
                return deny("a resync changes the device or the person");
            }
            if !added.is_empty() || new_admins.is_some() {
                return deny("a resync only replaces its own leaf");
            }
        }
        (None, None) => return deny("an external commit needs a path"),
    }

    // Admin changes: an admin may change them; anyone may drop the devices whose last
    // leaf this commit removes; else only the successor, when no live admin is left.
    let departing: BTreeSet<String> = removed
        .iter()
        .filter_map(|i| leaves.get(i))
        .map(|l| l.binding.device_id.clone())
        .filter(|d| admins.contains(d))
        .collect();
    let committer_admin = committer_index.is_some_and(is_admin);
    if let (Some(next), Some(c)) = (&new_admins, committer_index) {
        let dropping_departed: BTreeSet<String> = admins.difference(&departing).cloned().collect();
        if !committer_admin && *next != dropping_departed {
            // The successor rule.
            let me = leaf(c)?;
            let all_own = next.iter().all(|id| {
                leaves.values().any(|l| {
                    l.binding.device_id == *id && l.person.person_id == me.person.person_id
                })
            });
            if !all_own {
                return deny("only an admin changes the admins");
            }
            revoked_admin_removed = true;
        }
    }
    if revoked_admin_removed {
        let live_admin = leaves.iter().any(|(i, l)| {
            admins.contains(&l.binding.device_id)
                && !removed.contains(i)
                && !revocations.is_revoked(&l.binding.device_id)
        });
        if live_admin {
            return deny("an admin device is still in the group");
        }
        // The successor is the lowest leaf that stays and is not revoked.
        let successor = leaves
            .iter()
            .find(|(i, l)| !removed.contains(i) && !revocations.is_revoked(&l.binding.device_id))
            .map(|(i, _)| *i);
        if successor != committer_index {
            return deny("only the successor acts when no admin is left");
        }
        if new_admins.is_none() {
            return deny("the successor must name the new admins");
        }
    }

    // The group after the commit keeps the invariants.
    let mut after: BTreeMap<u32, LeafInfo> = leaves
        .iter()
        .filter(|(i, _)| !removed.contains(i))
        .map(|(i, l)| (*i, l.clone()))
        .collect();
    let mut next_index = u32::MAX;
    for info in &added {
        after.insert(next_index, info.clone());
        next_index -= 1;
    }
    match (committer_index, &path_leaf) {
        (Some(c), Some(info)) => {
            after.insert(c, info.clone());
        }
        (None, Some(info)) => {
            after.insert(next_index, info.clone());
        }
        _ => {}
    }
    let admins_after = new_admins.clone().unwrap_or_else(|| admins.clone());
    check_invariants(&after, &admins_after)?;

    let resync = committer_index.is_none();
    Ok(CommitSummary {
        committer: match (committer_index, &path_leaf) {
            (Some(c), _) => Some(leaf(c)?.binding.device_id.clone()),
            (None, Some(info)) => Some(info.binding.device_id.clone()),
            _ => None,
        },
        added: added.iter().map(|l| l.binding.device_id.clone()).collect(),
        removed: if resync {
            vec![]
        } else {
            removed
                .iter()
                .filter_map(|i| leaves.get(i))
                .map(|l| l.binding.device_id.clone())
                .collect()
        },
        admins: new_admins,
        own_adds,
    })
}

/// The leaf index as an OpenMLS type.
pub fn leaf_index(i: u32) -> LeafNodeIndex {
    LeafNodeIndex::new(i)
}
