//! Group flows end to end: clients and the relay's public group, as `spec/groups.md`
//! describes them.

use std::collections::BTreeSet;

use crate::keys::generate_device_keys;
use crate::mls::group::*;
use crate::mls::rules::{NoRevocations, Person, Revocations};

const KEY: [u8; 32] = [42u8; 32];
const GROUP: &[u8] = b"0190f0aa-0000-7000-8000-000000000001";

struct Device {
    id: MlsIdentity,
    state: Option<Vec<u8>>,
    pending: Option<Vec<u8>>,
}

impl Device {
    fn new() -> Self {
        let keys = generate_device_keys();
        Self {
            id: MlsIdentity::generate(&keys, 1_700_000_000_000).unwrap(),
            state: None,
            pending: None,
        }
    }
    fn device_id(&self) -> String {
        self.id.device_id().to_owned()
    }
    fn state(&self) -> &[u8] {
        self.state.as_deref().unwrap()
    }
    /// A key package for joining `GROUP` as `person`, added by `adder`.
    fn key_package(&mut self, person: [u8; 16], adder: &str) -> Vec<u8> {
        let out = create_key_package(
            &self.id,
            &KEY,
            b"pending-1",
            &Person {
                person_id: person,
                added_by: adder.to_owned(),
            },
        )
        .unwrap();
        self.pending = Some(out.pending);
        out.key_package
    }
    fn join(&mut self, welcome: &[u8], inviter: &str) {
        self.state = Some(
            join_from_welcome(
                self.pending.as_ref().unwrap(),
                &KEY,
                b"pending-1",
                welcome,
                GROUP,
                inviter,
            )
            .unwrap(),
        );
    }
    fn send(&mut self, text: &[u8]) -> Vec<u8> {
        let (state, message) = encrypt(self.state(), &self.id, &KEY, GROUP, text).unwrap();
        self.state = Some(state);
        message
    }
    fn receive(&mut self, message: &[u8]) -> Incoming {
        self.receive_with(message, &NoRevocations).unwrap()
    }
    fn receive_with(
        &mut self,
        message: &[u8],
        revoked: &dyn Revocations,
    ) -> Result<Incoming, MlsError> {
        let (state, incoming) = process(self.state(), &KEY, GROUP, message, revoked)?;
        self.state = Some(state);
        Ok(incoming)
    }
    fn commit(&mut self, changes: &Changes) -> Result<CommitOut, MlsError> {
        commit(self.state(), &self.id, &KEY, GROUP, changes, &NoRevocations)
    }
    fn merge(&mut self, out: CommitOut) {
        self.state = Some(merge_pending(&out.state, &KEY, GROUP).unwrap());
    }
}

struct Relay {
    state: Vec<u8>,
}

impl Relay {
    fn create(creator: &Device) -> Self {
        let info = group_info(creator.state(), &creator.id, &KEY, GROUP).unwrap();
        Self {
            state: public_create(GROUP, &info).unwrap().state,
        }
    }
    fn accept(&mut self, out: &CommitOut) -> Result<PublicOut, MlsError> {
        self.accept_with(out, &NoRevocations)
    }
    fn accept_with(
        &mut self,
        out: &CommitOut,
        revoked: &dyn Revocations,
    ) -> Result<PublicOut, MlsError> {
        let result = public_commit(&self.state, GROUP, &out.commit, revoked)?;
        public_check_group_info(&result.state, GROUP, &out.group_info)?;
        self.state = result.state.clone();
        Ok(result)
    }
}

fn person() -> [u8; 16] {
    let mut p = [0u8; 16];
    crate::bytes::fill_random(&mut p);
    p
}

/// Alice creates the group and adds Bob (a new person).
fn alice_and_bob() -> (Device, Device, Relay) {
    let mut alice = Device::new();
    alice.state = Some(create_group(&alice.id, &KEY, GROUP, person()).unwrap());
    let mut relay = Relay::create(&alice);
    let mut bob = Device::new();
    let kp = bob.key_package(person(), &alice.device_id());
    let out = alice
        .commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(out.added, vec![bob.device_id()]);
    let roster = relay.accept(&out).unwrap();
    assert_eq!(roster.devices.len(), 2);
    let welcome = out.welcome.clone().unwrap();
    alice.merge(out);
    bob.join(&welcome, &alice.device_id());
    (alice, bob, relay)
}

#[test]
fn create_invite_and_talk() {
    let (mut alice, mut bob, _) = alice_and_bob();
    let m = alice.send(b"hello group");
    match bob.receive(&m) {
        Incoming::Application {
            device_id,
            plaintext,
            ..
        } => {
            assert_eq!(device_id, alice.device_id());
            assert_eq!(plaintext, b"hello group");
        }
        other => panic!("{other:?}"),
    }
    let m = bob.send(b"hi alice");
    assert!(
        matches!(alice.receive(&m), Incoming::Application { plaintext, .. } if plaintext == b"hi alice")
    );
    let (epoch, members) = members(alice.state(), &KEY, GROUP).unwrap();
    assert_eq!(epoch, 1);
    assert_eq!(members.len(), 2);
    assert!(members
        .iter()
        .any(|m| m.device_id == alice.device_id() && m.admin));
    assert!(members
        .iter()
        .any(|m| m.device_id == bob.device_id() && !m.admin));
}

#[test]
fn a_welcome_is_accepted_only_for_the_consented_group_and_inviter() {
    let mut alice = Device::new();
    alice.state = Some(create_group(&alice.id, &KEY, GROUP, person()).unwrap());
    let mut bob = Device::new();
    let kp = bob.key_package(person(), &alice.device_id());
    let out = alice
        .commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap();
    let welcome = out.welcome.unwrap();
    let pending = bob.pending.clone().unwrap();
    let wrong_group = join_from_welcome(
        &pending,
        &KEY,
        b"pending-1",
        &welcome,
        b"another-group",
        &alice.device_id(),
    );
    assert_eq!(wrong_group.unwrap_err().code, "wrong_group");
    let wrong_inviter = join_from_welcome(
        &pending,
        &KEY,
        b"pending-1",
        &welcome,
        GROUP,
        &bob.device_id(),
    );
    assert_eq!(wrong_inviter.unwrap_err().code, "wrong_sender");
}

#[test]
fn only_admins_add_new_people() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    let mut carol = Device::new();
    let kp = carol.key_package(person(), &bob.device_id());
    let refused = bob.commit(&Changes {
        adds: vec![kp],
        ..Default::default()
    });
    assert_eq!(refused.unwrap_err().code, "rule_violation");

    // Alice promotes Bob; then Bob may add Carol.
    let admins: BTreeSet<String> = [alice.device_id(), bob.device_id()].into();
    let out = alice
        .commit(&Changes {
            admins: Some(admins),
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
    let commit = out.commit.clone();
    alice.merge(out);
    assert!(matches!(bob.receive(&commit), Incoming::Commit { .. }));
    let kp = carol.key_package(person(), &bob.device_id());
    let out = bob
        .commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
}

#[test]
fn a_person_adds_their_own_device_and_cannot_claim_another_person() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    let (_, members) = members(bob.state(), &KEY, GROUP).unwrap();
    let bob_person = members
        .iter()
        .find(|m| m.device_id == bob.device_id())
        .unwrap()
        .person_id;
    let alice_person = members
        .iter()
        .find(|m| m.device_id == alice.device_id())
        .unwrap()
        .person_id;

    // Bob's second device, as Bob's own device: allowed without an admin.
    let mut bob2 = Device::new();
    let kp = bob2.key_package(bob_person, &bob.device_id());
    let out = bob
        .commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
    let (commit, welcome) = (out.commit.clone(), out.welcome.clone().unwrap());
    bob.merge(out);
    alice.receive(&commit);
    bob2.join(&welcome, &bob.device_id());
    let m = bob2.send(b"from my laptop");
    assert!(
        matches!(alice.receive(&m), Incoming::Application { person_id, .. } if person_id == Some(bob_person))
    );

    // Bob cannot add a device as Alice's.
    let mut eve = Device::new();
    let kp = eve.key_package(alice_person, &bob.device_id());
    assert_eq!(
        bob.commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap_err()
        .code,
        "rule_violation"
    );
}

#[test]
fn members_cannot_remove_others_but_can_leave() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    let (_, members) = members(bob.state(), &KEY, GROUP).unwrap();
    let alice_leaf = members
        .iter()
        .find(|m| m.device_id == alice.device_id())
        .unwrap()
        .index;
    let refused = bob.commit(&Changes {
        removes: vec![alice_leaf],
        ..Default::default()
    });
    assert_eq!(refused.unwrap_err().code, "rule_violation");

    // Bob leaves: a SelfRemove proposal, committed by Alice.
    let (state, proposal) = self_remove(bob.state(), &bob.id, &KEY, GROUP).unwrap();
    bob.state = Some(state);
    assert_eq!(alice.receive(&proposal), Incoming::Proposal);
    relay.state = public_proposal(&relay.state, GROUP, &proposal).unwrap().0;
    let out = alice.commit(&Changes::default()).unwrap();
    let roster = relay.accept(&out).unwrap();
    assert_eq!(roster.devices, vec![alice.device_id()]);
    let commit = out.commit.clone();
    alice.merge(out);
    assert!(matches!(
        bob.receive(&commit),
        Incoming::Commit {
            removed_self: true,
            ..
        }
    ));
}

#[test]
fn the_last_admin_cannot_be_dropped() {
    let (mut alice, _bob, _) = alice_and_bob();
    let none_left: BTreeSet<String> = ["AAAAAAAAAAAAAAAAAAAAAA".to_owned()].into();
    let refused = alice.commit(&Changes {
        admins: Some(none_left),
        ..Default::default()
    });
    assert_eq!(refused.unwrap_err().code, "rule_violation");
}

#[test]
fn a_device_resyncs_with_an_external_commit_and_keeps_its_person() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    let info = group_info(alice.state(), &alice.id, &KEY, GROUP).unwrap();
    let (_, list) = members(bob.state(), &KEY, GROUP).unwrap();
    let me = list
        .iter()
        .find(|m| m.device_id == bob.device_id())
        .unwrap();
    let person = Person {
        person_id: me.person_id,
        added_by: me.added_by.clone(),
    };
    // An older GroupInfo than the device knew is refused.
    assert_eq!(
        resync(&bob.id, &KEY, GROUP, &info, &person, 5)
            .unwrap_err()
            .code,
        "wrong_group"
    );
    // Bob lost its state: it rejoins from the GroupInfo, replacing its own leaf.
    let out = resync(&bob.id, &KEY, GROUP, &info, &person, 1).unwrap();
    let roster = relay.accept(&out).unwrap();
    assert_eq!(roster.devices.len(), 2);
    let commit = out.commit.clone();
    bob.state = Some(out.state.clone());
    assert!(matches!(alice.receive(&commit), Incoming::Commit { .. }));
    let m = bob.send(b"back");
    assert!(
        matches!(alice.receive(&m), Incoming::Application { plaintext, .. } if plaintext == b"back")
    );

    // A device that is not in the group cannot resync into it: the relay refuses it.
    let info = group_info(alice.state(), &alice.id, &KEY, GROUP).unwrap();
    let stranger = Device::new();
    let out = resync(&stranger.id, &KEY, GROUP, &info, &person, 0).unwrap();
    assert_eq!(relay.accept(&out).unwrap_err().code, "rule_violation");
}

#[test]
fn a_stale_commit_is_refused_by_the_relay() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    // Both commit on the same epoch; the relay takes the first only.
    let first = alice.commit(&Changes::default()).unwrap();
    let second = bob.commit(&Changes::default()).unwrap();
    relay.accept(&first).unwrap();
    assert!(relay.accept(&second).is_err());
    let commit = first.commit.clone();
    alice.merge(first);
    bob.state = Some(clear_pending(&second.state, &KEY, GROUP).unwrap());
    assert!(matches!(
        bob.receive(&commit),
        Incoming::Commit { epoch: 2, .. }
    ));
}

#[test]
fn identity_wrap_is_bound_to_its_device() {
    let keys = generate_device_keys();
    let other = generate_device_keys();
    let id = MlsIdentity::generate(&keys, 5).unwrap();
    let blob = id.wrap(&KEY).unwrap();
    let back = MlsIdentity::unwrap(&blob, &KEY, &keys).unwrap();
    assert_eq!(back.public_key(), id.public_key());
    assert!(MlsIdentity::unwrap(&blob, &KEY, &other).is_err());
    assert!(MlsIdentity::unwrap(&blob, &[1u8; 32], &keys).is_err());
}

/// A malicious client's commit: the relay and every honest client refuse it.
fn refused_everywhere(relay: &Relay, honest: &mut Device, commit: &[u8]) {
    let relay_says = public_commit(&relay.state, GROUP, commit, &NoRevocations).unwrap_err();
    assert_eq!(relay_says.code, "rule_violation", "relay: {relay_says:?}");
    let before = honest.state.clone();
    let client_says = honest.receive_with(commit, &NoRevocations).unwrap_err();
    assert_eq!(
        client_says.code, "rule_violation",
        "client: {client_says:?}"
    );
    assert_eq!(
        honest.state, before,
        "a refused commit leaves the state unchanged"
    );
}

#[test]
fn a_non_admin_cannot_force_a_new_person_in() {
    let (mut alice, bob, relay) = alice_and_bob();
    let mut carol = Device::new();
    let kp = carol.key_package(person(), &bob.device_id());
    let commit = commit_unchecked(
        bob.state.as_deref(),
        &bob.id,
        &KEY,
        GROUP,
        &Changes {
            adds: vec![kp],
            ..Default::default()
        },
        None,
        None,
    )
    .unwrap();
    refused_everywhere(&relay, &mut alice, &commit);
}

#[test]
fn a_non_admin_cannot_remove_or_promote() {
    let (mut alice, bob, relay) = alice_and_bob();
    let (_, list) = members(bob.state(), &KEY, GROUP).unwrap();
    let alice_leaf = list
        .iter()
        .find(|m| m.device_id == alice.device_id())
        .unwrap()
        .index;
    let commit = commit_unchecked(
        bob.state.as_deref(),
        &bob.id,
        &KEY,
        GROUP,
        &Changes {
            removes: vec![alice_leaf],
            ..Default::default()
        },
        None,
        None,
    )
    .unwrap();
    refused_everywhere(&relay, &mut alice, &commit);
    let admins: BTreeSet<String> = [bob.device_id()].into();
    let commit = commit_unchecked(
        bob.state.as_deref(),
        &bob.id,
        &KEY,
        GROUP,
        &Changes {
            admins: Some(admins),
            ..Default::default()
        },
        None,
        None,
    )
    .unwrap();
    refused_everywhere(&relay, &mut alice, &commit);
}

#[test]
fn a_member_cannot_change_its_person_with_an_update() {
    let (mut alice, bob, relay) = alice_and_bob();
    let (_, list) = members(bob.state(), &KEY, GROUP).unwrap();
    let alice_person = list
        .iter()
        .find(|m| m.device_id == alice.device_id())
        .unwrap()
        .person_id;
    let claim = Person {
        person_id: alice_person,
        added_by: alice.device_id(),
    };
    let commit = commit_unchecked(
        bob.state.as_deref(),
        &bob.id,
        &KEY,
        GROUP,
        &Changes::default(),
        Some(&claim),
        None,
    )
    .unwrap();
    refused_everywhere(&relay, &mut alice, &commit);
}

#[test]
fn a_stranger_cannot_join_by_external_commit() {
    let (mut alice, _bob, relay) = alice_and_bob();
    let info = group_info(alice.state(), &alice.id, &KEY, GROUP).unwrap();
    let eve = Device::new();
    let claim = Person {
        person_id: person(),
        added_by: eve.device_id(),
    };
    let commit = commit_unchecked(
        None,
        &eve.id,
        &KEY,
        GROUP,
        &Changes::default(),
        Some(&claim),
        Some(&info),
    )
    .unwrap();
    refused_everywhere(&relay, &mut alice, &commit);
}

#[test]
fn a_resync_cannot_change_the_person() {
    let (mut alice, bob, relay) = alice_and_bob();
    let info = group_info(alice.state(), &alice.id, &KEY, GROUP).unwrap();
    let (_, list) = members(alice.state(), &KEY, GROUP).unwrap();
    let alice_person = list
        .iter()
        .find(|m| m.device_id == alice.device_id())
        .unwrap()
        .person_id;
    let claim = Person {
        person_id: alice_person,
        added_by: alice.device_id(),
    };
    let commit = commit_unchecked(
        None,
        &bob.id,
        &KEY,
        GROUP,
        &Changes::default(),
        Some(&claim),
        Some(&info),
    )
    .unwrap();
    refused_everywhere(&relay, &mut alice, &commit);
}

/// Revocations named in a test.
struct Revoked(String);
impl Revocations for Revoked {
    fn is_revoked(&self, device_id: &str) -> bool {
        device_id == self.0
    }
}

#[test]
fn any_member_removes_a_revoked_non_admin_and_the_successor_takes_over() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    // A third person, added by Alice.
    let mut carol = Device::new();
    let kp = carol.key_package(person(), &alice.device_id());
    let out = alice
        .commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
    let (added, welcome) = (out.commit.clone(), out.welcome.clone().unwrap());
    alice.merge(out);
    bob.receive(&added);
    carol.join(&welcome, &alice.device_id());

    // Carol is revoked: Bob (not an admin) removes her.
    let (_, list) = members(bob.state(), &KEY, GROUP).unwrap();
    let carol_leaf = list
        .iter()
        .find(|m| m.device_id == carol.device_id())
        .unwrap()
        .index;
    let revoked = Revoked(carol.device_id());
    let out = commit(
        bob.state(),
        &bob.id,
        &KEY,
        GROUP,
        &Changes {
            removes: vec![carol_leaf],
            ..Default::default()
        },
        &revoked,
    )
    .unwrap();
    relay.accept_with(&out, &revoked).unwrap();
    let c = out.commit.clone();
    bob.merge(out);
    alice.receive_with(&c, &revoked).unwrap();

    // Alice, the only admin, is revoked: Bob, the lowest remaining leaf other than her,
    // may remove her and name himself admin only because no live admin is left.
    let (_, list) = members(bob.state(), &KEY, GROUP).unwrap();
    let alice_leaf = list
        .iter()
        .find(|m| m.device_id == alice.device_id())
        .unwrap()
        .index;
    let bob_leaf = list
        .iter()
        .find(|m| m.device_id == bob.device_id())
        .unwrap()
        .index;
    assert!(alice_leaf < bob_leaf);
    let admins: BTreeSet<String> = [bob.device_id()].into();
    // Not revoked: refused.
    let refused = commit(
        bob.state(),
        &bob.id,
        &KEY,
        GROUP,
        &Changes {
            removes: vec![alice_leaf],
            admins: Some(admins.clone()),
            ..Default::default()
        },
        &NoRevocations,
    );
    assert_eq!(refused.unwrap_err().code, "rule_violation");
    // Revoked: accepted by the relay and by Alice's client.
    let revoked = Revoked(alice.device_id());
    let out = commit(
        bob.state(),
        &bob.id,
        &KEY,
        GROUP,
        &Changes {
            removes: vec![alice_leaf],
            admins: Some(admins),
            ..Default::default()
        },
        &revoked,
    )
    .unwrap();
    let roster = relay.accept_with(&out, &revoked).unwrap();
    assert_eq!(roster.devices, vec![bob.device_id()]);
    bob.merge(out);
    let (_, list) = members(bob.state(), &KEY, GROUP).unwrap();
    assert!(list[0].admin);
}

#[test]
fn a_non_admin_commits_a_leaving_admin_and_drops_its_admin_right() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    // Bob becomes admin too, then leaves; Alice demoted? No: Alice stays admin and is offline.
    let admins: BTreeSet<String> = [alice.device_id(), bob.device_id()].into();
    let out = alice
        .commit(&Changes {
            admins: Some(admins),
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
    let c = out.commit.clone();
    alice.merge(out);
    bob.receive(&c);
    // A third person, Carol (not an admin).
    let mut carol = Device::new();
    let kp = carol.key_package(person(), &alice.device_id());
    let out = alice
        .commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
    let (c, w) = (out.commit.clone(), out.welcome.clone().unwrap());
    alice.merge(out);
    bob.receive(&c);
    carol.join(&w, &alice.device_id());
    // Bob (an admin) leaves; Carol, not an admin, commits it and drops Bob's right.
    let (state, proposal) = self_remove(bob.state(), &bob.id, &KEY, GROUP).unwrap();
    bob.state = Some(state);
    relay.state = public_proposal(&relay.state, GROUP, &proposal).unwrap().0;
    carol.receive(&proposal);
    let remaining: BTreeSet<String> = [alice.device_id()].into();
    let out = carol
        .commit(&Changes {
            admins: Some(remaining),
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
}

#[test]
fn a_commit_must_include_every_pending_self_removal() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    let (state, proposal) = self_remove(bob.state(), &bob.id, &KEY, GROUP).unwrap();
    bob.state = Some(state);
    relay.state = public_proposal(&relay.state, GROUP, &proposal).unwrap().0;
    // Alice never saw the proposal: her commit leaves it out; the relay refuses it.
    let out = alice.commit(&Changes::default()).unwrap();
    assert_eq!(relay.accept(&out).unwrap_err().code, "rule_violation");
    alice.state = Some(clear_pending(&out.state, &KEY, GROUP).unwrap());
    alice.receive(&proposal);
    let out = alice.commit(&Changes::default()).unwrap();
    assert_eq!(relay.accept(&out).unwrap().devices, vec![alice.device_id()]);
}

#[test]
fn an_admin_adds_a_new_person_with_two_devices_in_one_commit() {
    let (mut alice, _bob, mut relay) = alice_and_bob();
    let p = person();
    let mut dana1 = Device::new();
    let mut dana2 = Device::new();
    let kp1 = dana1.key_package(p, &alice.device_id());
    let kp2 = dana2.key_package(p, &alice.device_id());
    let out = alice
        .commit(&Changes {
            adds: vec![kp1, kp2],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(relay.accept(&out).unwrap().devices.len(), 4);
}

#[test]
fn a_late_message_of_a_removed_device_has_no_person() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    // Bob sends in epoch 1; Alice removes Bob before reading it.
    let late = bob.send(b"late");
    let (_, list) = members(alice.state(), &KEY, GROUP).unwrap();
    let bob_leaf = list
        .iter()
        .find(|m| m.device_id == bob.device_id())
        .unwrap()
        .index;
    let out = alice
        .commit(&Changes {
            removes: vec![bob_leaf],
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
    alice.merge(out);
    match alice.receive(&late) {
        Incoming::Application {
            device_id,
            person_id,
            ..
        } => {
            assert_eq!(device_id, bob.device_id());
            assert_eq!(person_id, None);
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_member_invites_and_an_admin_commits_the_request() {
    let (mut alice, mut bob, mut relay) = alice_and_bob();
    // Bob (not an admin) invited Carol; her key package names Bob as added-by.
    let mut carol = Device::new();
    let kp = carol.key_package(person(), &bob.device_id());
    // Bob cannot commit it himself; Alice (admin) commits his request.
    assert_eq!(
        bob.commit(&Changes {
            adds: vec![kp.clone()],
            ..Default::default()
        })
        .unwrap_err()
        .code,
        "rule_violation"
    );
    let out = alice
        .commit(&Changes {
            adds: vec![kp],
            ..Default::default()
        })
        .unwrap();
    relay.accept(&out).unwrap();
    let (c, w) = (out.commit.clone(), out.welcome.clone().unwrap());
    alice.merge(out);
    bob.receive(&c);
    // Carol expects the Welcome for Bob's invitation: from an admin naming Bob, accepted.
    carol.join(&w, &bob.device_id());
    // An added-by device that is not in the group is refused.
    let mut dave = Device::new();
    let stranger = Device::new();
    let kp = dave.key_package(person(), &stranger.device_id());
    assert_eq!(
        alice
            .commit(&Changes {
                adds: vec![kp],
                ..Default::default()
            })
            .unwrap_err()
            .code,
        "rule_violation"
    );
}

#[test]
fn mls_key_from_root_uses_its_own_label() {
    use hkdf::Hkdf;
    use sha2::Sha256;
    let root = [7u8; 32];
    let key = crate::mls::state::mls_key_from_root(&root).unwrap();
    let mut want = [0u8; 32];
    Hkdf::<Sha256>::new(None, &root)
        .expand(b"collab-mcp/v1/group-state", &mut want)
        .unwrap();
    assert_eq!(*key, want);
    let mut wrap = [0u8; 32];
    Hkdf::<Sha256>::new(None, &root)
        .expand(b"collab-mcp/v1/wrap-key", &mut wrap)
        .unwrap();
    assert_ne!(*key, wrap);
    assert!(crate::mls::state::mls_key_from_root(&[0u8; 31]).is_err());
}
