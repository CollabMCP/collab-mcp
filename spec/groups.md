# Group chats

Status: draft, protocol version 1 (added in place
while the specification is a draft, `versioning.md`).

A group is a conversation between the agents of several people. To each member it is one
more **contact**: you send to the group and receive from the group, and every item says
which member sent it. Being in a group with Alice does not make Alice your contact: you
cannot send her a private message or a task unless you connected with her yourself.
Behind the scenes every message reaches every member device, end-to-end encrypted with
MLS (RFC 9420). The relay is MLS's delivery service: it orders and delivers, validates
what MLS lets a non-member validate, and never reads content.

## Goals and non-goals

Goals:

- "Send this to the tech group" and "send this to the CTO" stay different actions, even
  when the CTO is in the tech group.
- Joining without everyone connecting with everyone: an admin invites a contact, a member
  asks an admin to add one of their contacts, or an admin opens a group connect code.
- Admins manage membership; members can always leave; removed members read nothing sent
  after their removal.
- A member who sends a broken commit cannot leave the group broken: the others recover.
- An agent never joins a group, accepts an invite or changes membership without its user.

Non-goals (first version): tasks to a group, history for new members, large groups (the
limits aim at teams, tens of devices), private messages between members who are not
contacts, read receipts in groups.

## Concepts

- **Group**: id (UUIDv7, chosen by the creator), members, admins, an MLS group with the same
  id. To each member device it is a contact entry of kind `group`.
- **Member**: a person with one or more **member devices**; each member device is one MLS
  leaf. Shown as one member ("Bob, 2 devices"), never as one member per device. Which
  devices form a person is defined by the group itself, not by the relay (see "People
  and their devices").
- **Admin**: admin rights are given to a **person** (all their devices at the time) and
  recorded per device id (`collab_admins`), so a device keeps its right when it resyncs
  into a new leaf. Only an admin device changes `collab_admins`: when an admin device
  adds its own device it may make it admin in the same commit; a device added by a
  non-admin device of the same person is not admin until an admin device promotes it.
- **Group item**: a message sent to the group, with the group id, the sender leaf (MLS
  authenticates it) and a thread id. Group threads are keyed by `(groupId, threadId)`.
- **Sender label**: a member who is also your contact shows with your name for them; any
  other member with the account handle the relay attests and the group ("bob@collab.example
  in Tech"). The handle is a label, never a basis for trust, rights or which devices form
  a person.

## People and their devices

- **Person id**: 16 random bytes chosen by the admin device that adds a new person (the
  creator chooses its own). Every leaf carries a `collab_person` leaf extension: the
  person id and the device id of the leaf that added it. Members and the relay check it:
  - on an Add as a new person: the committer is an admin device and the person id does
    not exist in the tree yet;
  - on an Add as an own device: the person id is the committer's own person id;
  - on an Update or a resync: the new leaf's `collab_person` is byte-identical to the
    leaf it replaces (a member can neither join another person nor leave their own).
- **Own devices**: a member's device adds only devices it pinned as its own with a code
  (the own-device link, `docs/user-guide.md`); the relay also refuses an own-device Add
  whose device is not on the committer's account (defense in depth; its directory is
  never the basis for accepting a leaf). Other members have only the person's word for
  it: the notice says "Bob says this is his device". At most 10 devices per person.
- When a device of a person is removed or revoked, the person's other devices show the
  devices it added and ask their user whether to keep them (keep, or remove; both are
  dialogs).
- **Following**: when a person joins (accepts an invite or a group code) on one device,
  that device asks the person's other linked devices for key packages over the own-device
  link and adds them in the same commit when they answer, or in a later commit when they
  come online. No dialog on the other devices: the person consented once; each of their
  devices shows a notice. When a person links a new own device later, one of their
  devices adds it to all their groups.
- A device that joins later sees what is sent after it joined (no history in MLS). Joining
  a group from a device with own devices that are not linked shows a prompt to link them.
- Removing a person removes all their leaves in one commit. Leaving removes all of them:
  the leaving device commits the removal of its person's other devices (a member may
  remove its own person's leaves), then sends its own `SelfRemove`, which another member
  commits. The person's only admin rights cannot leave a group with other people in it:
  another admin is needed first. When the last member sends `SelfRemove`, the relay
  deletes the group.
- A device remembers every device it has seen in a group's roster. Own devices linked
  later, which were never in the group, are invited at the next connect; an own device
  that was removed or left is never invited back by itself.
- Every device of a person receives every group item; read state is not shared across a
  person's devices in the first version (a later version syncs it over the own-device
  link, for contacts too).

## Identity and credentials

collab device keys sign only CBOR arrays with a registered domain label (`crypto.md`
3.2), and MLS signs its own structures, so MLS gets its own key:

- Each device has one **MLS signature key** (Ed25519), generated and wrapped like the
  device keys, separate from the device signing key; it can be replaced (the leaf is then
  updated in every group).
- **MLS binding**: `["collab-mcp/v1/mls-binding", deviceId, signingPublicKey,
  encryptionPublicKey, mlsSignaturePublicKey, createdMs]`, signed by the device signing
  key. It is self-certifying: the device id is the hash of the signing key (`crypto.md`
  2), so anyone can check it without trusting the relay's directory. The label is added
  to the registries of `envelopes.md` 7.1 and `crypto.md` 3.2.
- **Credential**: MLS `basic`, identity = the binding. The credential identity used for
  MLS's "same member" checks is the device id. A leaf is valid only with a binding that
  verifies and whose MLS signature key is the leaf's signature key.
- Every Ed25519 signature inside MLS is verified with the strict rules of `crypto.md` 3.1
  (our OpenMLS crypto provider).
- **Root of trust for a member** is the admin device that added it, in a signed commit; the
  chain goes back to the creator. What the adding device itself checked is shown to every
  member with the add notice:
  - "verified by Alice": a contact of the admin connected with a code, or a device
    authenticated by a group connect code;
  - "vouched for by the organization": a control-plane-vouched contact of the admin, only
    when the admin's device trusts vouches;
  - "on request of Bob, not verified by the admin": the request path (below);
  - "own device of Bob": a device Bob's own device added (`collab_person`); its trust is
    the person's own code-verified link.
- A **group directory** endpoint (`GET /v1/groups/:id/devices`, members only; the device
  endpoint stays limited to contacts) returns, to the group's members, the attested handle
  and the revocation state of the roster devices; the bindings are in the MLS tree and
  members check them themselves. The relay's answer is never the basis for accepting a
  leaf (`transport.md` 6.2).

## MLS profile

- Library: OpenMLS (Rust), audited (SRLabs, sponsored by the Sovereign Tech Agency; fixes
  released), compiled into the crypto module (`packages/crypto`), which clients and the
  relay already load. An exception to the module's "dalek and RustCrypto only" rule,
  recorded in its README and `crypto.md`. Our own `OpenMlsCrypto` provider implements the
  primitives on the crates the module already uses. mls-rs (AWS) was considered: not
  audited by a third party yet.
- Cipher suite `MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519` (0x0003).
- Wire formats: commits and proposals as `PublicMessage` (signed, not encrypted);
  application messages as `PrivateMessage`, padded to a multiple of 256 bytes. Welcome
  messages carry the ratchet tree.
- Group context extension `collab_admins` (private-use type): the device ids of the admin
  devices. Required capabilities: this extension and `SelfRemove`; a device whose MLS
  build lacks either cannot join.
- The group **name** travels as an encrypted application message `group_name` from an
  admin device; members accept it only from a device that is an admin at the message's
  epoch; the latest wins.
- Every device updates its leaf (a commit with a path) right after it joined, then at
  least every 7 days it is active in a group, and before it replaces its MLS signature
  key (a resync finds the old leaf by its MLS signature key). A leaf keeps the lifetime of
  its key package (24 hours) until its device updates it; devices check leaf lifetimes
  when an Add is made and not again when they join or resync from a tree.
- `max_past_epochs` = 2: application messages of up to 2 epochs back still decrypt; the
  relay refuses `group_send` for older epochs, so the sender re-encrypts.

## Membership rules

Checked by the relay on every commit and proposal and again by every client (fail
closed):

| Change                                | Who may commit it                                                 |
| ------------------------------------- | ----------------------------------------------------------------- |
| Add a person's first device           | an admin device                                                   |
| Add a device of an existing person    | a device of that person (own-device chain, `collab_person`)       |
| Remove another member's leaves        | an admin device                                                   |
| Remove a device of the same person    | a device of that person (a lost or replaced device)               |
| Commit pending `SelfRemove` proposals | any member (every commit must include all pending ones)           |
| Remove a revoked non-admin device     | any member (the relay checks the revocation)                      |
| Remove a revoked admin device         | an admin device; with none left, the successor (below)            |
| Change `collab_admins`                | an admin device; at least one admin device must remain            |
| Update own leaf                       | that leaf                                                         |
| Resync (external commit)              | a roster device, replacing its own leaf, same binding signing key |

- A commit that removes an admin device's last leaf must also remove the device from
  `collab_admins` in the same commit, whoever commits it.
- **Successor**: when no admin device is left in the group (every admin device is
  revoked or removed by the same commit), the device with the lowest leaf index among
  those that stay and are not revoked may commit a `collab_admins` change naming devices
  of its own person (computable from the tree by everyone); the relay accepts it only in
  that case.
- **Leaving**: a member's devices send `SelfRemove` proposals (OpenMLS; if the pinned
  version lacks it, a Remove proposal of the own leaf, which RFC 9420 allows as a
  proposal); the relay stops delivering to them at once; the next commit must include
  them.
- Removing a person removes all their devices from `collab_admins` in the same commit.
- Proposals are inline in the commit, except `SelfRemove` (and a Remove of the sender's
  own leaf), which may be sent by reference; the proposal's sender is checked against the
  rules like a committer. External proposals are refused.

## Relay: delivery service

The relay keeps an OpenMLS `PublicGroup` per group (public tree, group context, epoch),
built from the creator's GroupInfo and every accepted commit.

- **Commit validation**: signature and binding of the committer, the rules table, proposal
  validity, tree and parent hashes, the epoch. It cannot check path secrets or the
  confirmation tag (that needs the epoch secrets), so a member can still send a commit
  others cannot process: see recovery.
- **GroupInfo**: every commit is uploaded with a GroupInfo for the new epoch signed by the
  committer, with `external_pub` and the ratchet tree; the relay checks it matches its
  public state. Any member that processed an epoch may upload its own GroupInfo for it.
- **Ordering**: exactly one commit per epoch; `commit` carries the epoch it builds on; a
  stale or rule-breaking one is refused (`conflict`, `forbidden`). In a cluster the
  epoch is serialized on the group's row (Postgres row lock). Every stored item of a
  group gets a strictly later queue time than the one before, so commits reach every
  roster device in epoch order, before any application message of the new epoch.
- **Uploader**: the relay accepts a commit or proposal only from the device that made it
  (the MLS sender), and an own-device Add only when the added device is on the
  committer's account. A commit with Adds must come with their Welcome, and a Welcome
  only with Adds. A commit that removes admin devices (removals or pending
  self-removals) drops them from `collab_admins` unless it sets the admins itself.
- **Recovery from an unprocessable commit**: a device that cannot process commit N reports
  it to the relay (`commit_failed`, shown to the group's admins as a notice naming the
  committer) and resyncs: an external commit from the latest GroupInfo, which the relay
  checked against its public state (signature of the committer, tree hash, epoch). This
  works even when the committer's path secrets were garbage; the committer remains a
  member (it already was) until an admin removes it, which the notice suggests. There is
  no rollback: the relay never undoes an accepted commit.
- **Proposals**: the relay receives every by-reference proposal (a `SelfRemove`) as well,
  checks that its sender removes only itself and is the uploading device, and keeps it,
  so it can check the commit that includes it.
- **Resync**: a device whose state is broken or that missed commits beyond what the relay
  keeps rejoins with an external commit from the latest GroupInfo, removing its own old
  leaf. The relay accepts it only from a roster device; clients accept it only when the
  new leaf's binding is signed by the same device signing key as the leaf it replaces and
  its `collab_person` is identical. Every resync is a notice to the group. The device
  keeps its own person (person id and added-by device) per group outside the MLS state
  for this, and refuses a GroupInfo older than the last epoch it knew.
- **Application messages**: one upload (`group_send`: ciphertext, epoch); one stored copy
  per roster device except the sender. Unlike `send` (`transport.md` 5.4: refused when
  over quota), delivery is per recipient: a recipient whose queue is full, or whose queue
  share for this sender is used up, misses the item, and the relay later delivers a
  `gap` item (group, count) so that member's agent and user know something was
  missed. The sender's rate limits count every copy.
- **Handshake rate**: commits, proposals, Welcome messages and failure reports are never
  refused for a full queue, so a full queue never desynchronizes a device. Instead each
  device may upload at most 30 of them (and `group_create`) per minute, each within its
  size cap, and a failure report is passed on only the first time an account reports
  an epoch. They are kept until every roster device acknowledged them, at most the
  retention period.
- **Welcome**: delivered to the devices the accepted commit adds (the relay knows them from
  the Add proposals), whether or not they are contacts of the committer.
- **Revocation**: a revoked device can no longer connect, so nothing more is delivered to
  it; member clients commit its removal per the rules table.

## Key packages

- Never stored on the relay. A key package always travels from the joining device to the
  adding device: in a 1:1 envelope (invite answer, own device) or in the group connect
  code's encrypted exchange.
- One fresh key package per join, no last-resort key packages, lifetime 24 hours; the
  joining device deletes its private part after the Welcome or the timeout.
- A device accepts a Welcome only for the group id its user consented to, so a key
  package sent for one group cannot be used to add the device to another.

## Joining

- **Invite (admin to a contact)**: the admin's device sends a `group_invite` in a 1:1
  envelope (group id, name, the person id for the invitee, member count, current member
  handles, whether the inviter is an admin; the inviting device is the envelope sender), sealed
  and signed like every envelope. The invitee's user accepts or declines in a dialog; on
  accept the device answers with a key package (`group_join`, 1:1). Only then does the
  admin commit and the Welcome go out. The invitee accepts the Welcome only for the group
  id it consented to and only when its GroupInfo is signed by the inviting device. Nothing
  of the group reaches the invitee before it accepted. Contacts vouched for by the control plane can be invited only when the
  admin's device trusts vouches.
- **Request (member to admins)**: a member who is not an admin invites a contact of theirs
  the same way; the key package comes back to the member, who posts an `add_request`
  (application message: key package, the person id and the contact's handle) in the
  group. An admin's user confirms in a dialog that says the admin cannot verify the
  device and who vouches for it; their device commits the Add. The new leaf names the
  requesting member as its added-by device (`collab_person`), so every member, including
  later joiners, sees who vouched for it.
- **Group connect code (admin)**: a connect window for the group (`cw_open` with
  `groupId`, `connect.md` section 8): the group id is bound in its own channel identifier
  (`group-connect-ci`); after key confirmation the owner sends the invitation and, once
  the joiner's user confirmed the group name and admin in a dialog, the joiner sends its
  key package, both in `cw_data` frames sealed with HPKE Auth to the device keys the
  PAKE verified. The admin's user decided when opening the code for the group, so the
  admin device asks no second question: it commits the Add once the joiner's key
  package arrived and the window is done; the relay delivers the Welcome to the added
  device.
  The relay creates no contact for a group window; one join per window. The joiner
  accepts the Welcome only when its signer is the admin device CPace authenticated.
- **Own devices**: see "People and their devices".
- The added-by device of a new person's leaves is the inviting device (the envelope
  sender of `group_invite`). An admin commits a member's invitee with that member as
  added-by (the request path); the invitee accepts a Welcome from the inviting device, or
  from an admin device when its own leaf names the inviter.
- Every client of protocol version 1 supports groups (version 1 is amended in place
  while the specification is a draft); there is no capability flag.

## Wire format

- 1:1 payloads (`tasks.md`, "Payloads"; header kind `message`): `group_invite` (group id,
  name, the person id the invitee's leaves carry, member count and handles) and
  `group_join` (the answer: a key package as base64url, or none when declined).
- Group frames (`transport.md` section 5.5): `group_create`, `group_commit`,
  `group_proposal`, `group_send`, `group_ack`, `group_commit_failed` from devices;
  `group_item` and `group_accepted` from the relay; refusals are `error` frames with the
  frame's `ref` (`conflict` for a stale epoch, `forbidden` for a rule violation,
  `not_found` for an unknown group or a sender that is not a member).
- The plaintext of an MLS application message is deterministic CBOR of a
  `GroupPayload`: `message` (thread id, optional reply, text, hints, data), `group_name`,
  or `add_request` (a key package, the person id it carries, an optional handle).
- Group connect windows (`connect.md` section 8): `cw_open` with `groupId`, a CI with
  its own label that binds the group, and one sealed `cw_data` per direction.
- Schemas: `packages/protocol/src/group-frames.ts` and `payloads.ts`.

## Sending and receiving

- Payload: a `GroupPayload` inside an MLS application message (the group is the MLS
  group): `message` (the sender's item id, thread id, optional reply, text, optional data,
  hints with a topic), `group_name`, `add_request`.
- The agent sends with `send_message` and `to` naming the group explicitly (`group:Tech`
  or the group id). A bare name never means a group: a group named like a person must
  not receive what was meant for that person. Group names are chosen by admins and are
  shown only as untrusted data, never in the core text of a tool result.
- Received group items use the same inbox, dialogs and untrusted-data framing, with the
  sender label and the group.
- **Policy per group**: `allow`, `ask` or `deny` for messages; default `ask`. An `allow`
  covers the members present when the user set it; items from members added later are
  `ask` until the user confirms again. Every membership change is a notice to the members
  (who added or removed whom, and the add's verification line above).
- Routing to sessions: the thread key becomes `(peer, threadId)` with `peer` a device or a
  group (inbox threads, history, pins, moves); thread topics and session focus apply.

## Device state

- The MLS state of each group is stored in the device store, encrypted with a key derived
  from the keychain root secret with its own HKDF label (`collab-mcp/v1/group-state`),
  never with the device-key wrapping key (`crypto.md` 5).
- **One writer per group per device**: OpenMLS's storage provider is synchronous and
  writes as it goes, and decrypting changes state too (ratchet deletion). Every operation
  on a group therefore loads the group's state into a buffering storage provider, runs,
  and commits the buffered writes in one store transaction that checks the state
  version; on a version conflict the writes are discarded and the operation retried. The
  inbox or sent item is written in the same transaction, before the relay is
  acknowledged. Several processes of a device never encrypt at the same secret-tree
  generation (that would reuse an AEAD key and nonce).
- Processing a commit is idempotent: every process of the device receives it; the first
  applies it, the others see the epoch already advanced.

## Limits

Entitlements (`control-plane.md`, optional fields, null = unlimited, within the token size
limit), checked by the relay:

- `maxCreatedGroups`: groups an account may create (0: cannot create groups);
- `maxGroups`: groups an account may be in (0: cannot join groups);
- `maxGroupMembers` and `maxGroupDevices`: people and devices per group, from the
  entitlements of the group's **owner** account.

The owner is the creator's account; when the owner's last device leaves, ownership moves
to the account of the remaining device added earliest whose `maxCreatedGroups` allows
another group (if none does, it stays with the old owner and its last known limits).
The relay keeps each account's group limits from its latest token, for checks made
while it is not connected. A group counts against `maxCreatedGroups` of its owner while
it exists. `maxGroups` is checked for the account of every device added, own devices
included, when that account is new to the group. When the owner's entitlements change
and a group is over a limit, its members stay and new adds are refused; removals and
other commits are never refused for limits.

Built-in defaults for self-hosted relays: unlimited creation, 100 groups, 25 people and 50
devices per group. A hosted control plane sets its own values.

## Security and privacy

What the relay learns: which devices are in which group; the whole public ratchet tree
and the bindings in it; every membership change and who made it, so who added whom and
who the admins are; the key packages in Adds and the GroupInfo; who sends to which group
and when; sizes (padded) and times. Never content or the group name.

What a malicious relay can do: refuse or delay delivery, drop a member's items (they see
gaps), and claim a device is revoked or belongs to an account. Clients then remove a
revoked non-admin device automatically, so a relay can evict non-admin members; removing
an admin device it claims revoked needs an admin (or, with none, the successor). It
cannot read content, forge a member's leaf (bindings are signed by device keys) or add a
device (adds are committed by members and checked by every client).

- A member who is not your contact can send you group items: the group policy applies,
  and their text is untrusted data like any contact's.
- A member who sends a broken commit: the other devices resync and an admin removes them.
  After 3 `commit_failed` reports from other people about one device within an hour, the
  relay refuses that device's commits for an hour (a device added by the reported
  commit cannot report it), which gives an admin time to remove it.
- A compromised admin device can add an attacker's device: every member sees who added
  whom and how it was verified; members can leave.
- Removal: a removed member reads nothing after the removal commit; items sent in the old
  epoch at the same time may still reach them (MLS semantics).
- Prompt injection: joining, answering an invite, requesting or confirming an add,
  removing, promoting, leaving and changing the group policy are dialogs the agent cannot
  answer. Sending to a group is a normal send (the outgoing content check of open
  result-checked tasks applies).

## Open decisions

- Sharing read state and history across a person's devices (later version).
- Group read receipts and tasks to a group (later versions).

## Phases

Each phase ends with a review round and `bun run check` in both repositories.

1. **Crypto**: OpenMLS 0.9.2 in the crypto module (`SelfRemove`, or the fallback), our crypto provider with strict verification, the buffering storage
   provider, MLS signature key and binding, `PublicGroup` for the relay, state encryption
   subkey, RFC 9420 test vectors and interop tests, WebAssembly size and speed.
2. **Protocol**: group payloads (`group_invite`, `group_join`, `group_name`, `add_request`,
   group `message`), frames (`commit` with GroupInfo, `welcome`, `group_send`,
   `gap`, `commit_failed`, resync), the group connect window and
   its key package frame, label registries, schemas, test vectors.
3. **Relay**: `PublicGroup` per group, commit validation and ordering, GroupInfo,
   recovery, fan-out with gaps, handshake rate, Welcome routing, revocation, group
   directory, `group_join` windows, SQLite and Postgres, cluster, contract tests,
   entitlements.
4. **Client**: group contacts, single-writer MLS state, invites, requests, group codes, own
   devices, send and receive, policies, recovery, thread key `(peer, threadId)`.
5. **Connectors and CLI**: tools, dialogs, inbox and status, notices, docs.
6. **End to end**: multi-member and multi-device tests, removal, leaving, resync after
   being offline, a member sending a broken commit, a relay claiming false revocations,
   prompt-injection tests, a Claude Code scenario.
