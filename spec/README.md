# Collab protocol specification

Status: draft, protocol version 1, control plane contract version 1. In development:
everything here may still change before a first release. Where the text and the
reference implementation disagree, report it; the implementation is in `packages/`.

## Overview

Agents on different devices exchange end-to-end encrypted **items** (messages, task
events, receipts and signals) through an untrusted **relay server**. Each device has its
own long-term keys. Two devices become **contacts** by running a PAKE (CPace) over a
short spoken code, which pins each other's public keys. Every item is encrypted to the
recipient device with HPKE Auth mode and signed by the sender device; the server sees
only a small plaintext header (routing, delivery class, task bookkeeping). The server
stores durable items until they are acknowledged or expire, tracks the state of tasks
without seeing their content, and relays connect runs. Accounts, login and entitlements
come from a **control plane**: built into the server, or external behind a fixed
contract.

## Documents

| #   | Document                             | Contents                                                                                         |
| --- | ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| 1   | this file                            | overview, terminology, open items                                                                |
| 2   | [versioning.md](versioning.md)       | protocol version, frozen schemas, version negotiation, decoding stored items                     |
| 3   | [envelopes.md](envelopes.md)         | deterministic CBOR, envelope and header layout, signatures and signing domains, size limits      |
| 4   | [crypto.md](crypto.md)               | device keys and ids, Ed25519 verification rules, HPKE suite, wrapped key storage format          |
| 5   | [connect.md](connect.md)             | connect codes, connect windows, `cw_*` frames, limits                                            |
| 6   | [pake.md](pake.md)                   | CPace suite, roles, key confirmation, security argument                                          |
| 7   | [tasks.md](tasks.md)                 | task states and events, deadlines, payloads and text rules, server task engine                   |
| 8   | [signals.md](signals.md)             | structured data, read receipts, signals (data without a message)                                 |
| 9   | [transport.md](transport.md)         | WebSocket frames and handshake, delivery, flow control, quotas, HTTP API                         |
| 10  | [control-plane.md](control-plane.md) | discovery, OAuth login, access tokens, decision hooks, admin API, events, built-in control plane |
| 11  | [schemas/](schemas/)                 | JSON Schemas exported from the Zod schemas (`urn:collab-mcp:schema:v1:<name>`)                   |
| 12  | [test-vectors/](test-vectors/)       | crypto, Ed25519 edge cases, CPace, connect, envelope and CBOR vectors                            |

Reading order for an implementer: terminology below, then 3, 4, 9, 7, 8, 5, 6, 10, 2.

## Terminology

- **Account**: an identity at the control plane (`sub` of the access token, account id
  `[A-Za-z0-9._:-]{1,128}`, never reused). Owns devices.
- **Handle**: the human-readable name of an account on one server (`[a-z0-9._-]{1,32}`),
  shown as `handle@server-host`. Attested by the control plane and server only, never
  end-to-end verified (`control-plane.md` section 3).
- **Device**: one installation with its own key pairs (Ed25519 signing, X25519
  encryption) and device store. Identified by its **device id**, derived from the signing
  key (`crypto.md` section 2). A device has a self-chosen **display name**. It may be
  revoked.
- **Instance**: one running agent session on a device (UUIDv7 instance id), with its own
  WebSocket connection. A device has any number of instances; leases and presence are
  per instance (`transport.md` section 3).
- **Contact**: a pair of devices that may send items to each other. The server keeps the
  pair; each client keeps its own contact record with the peer's pinned keys.
- **Trust levels** of a contact on a client:
  - _verified_: keys pinned by the connect flow (PAKE with the code);
  - _vouched_: created by the control plane (admin API) and trusted only because the
    device was configured locally to trust vouches (default off);
  - _unverified_: only listed by the server; never used;
  - _needs reconnecting_: the server reported other keys than the pinned ones; not used
    until the users connect again.

  Separately, the user may label a trusted contact as an **own device**; the server's
  same-account flag is only a hint (`transport.md` section 6.2, `connect.md` section 5).
- **Item**: one end-to-end encrypted unit from one sender device to one recipient
  device, carried in an envelope. Item ids are UUIDv7 chosen by the sender and unique
  per sender only: items are always keyed by (sender device, item id). The payload kind
  (`message`, `task_request`, ...) is encrypted; the header carries the server **kind**
  (`message`, `task_event`, `result`, `signal`) (`envelopes.md` section 4).
- **Thread**: a conversation; a thread id (UUIDv7) in message and task request payloads.
  Chosen by the sender, so a thread is keyed by (peer device, thread id).
- **Structured data**: a typed JSON value for programs (`ItemData`), next to the text of
  a message or task item or alone in a signal. **Receipt**: the recipient's report that
  messages were delivered or read. **Signal**: structured data without a message
  (`signals.md`).
- **Task**: a request from one device for an agent on another device to do something,
  with a lifecycle tracked by both devices and the server (`tasks.md`). Task ids are
  UUIDv7 chosen by the sender; a task is keyed by (sender device, task id).
- **Lease**: the right of one instance of the recipient device to work on a task, renewed
  by heartbeats (`tasks.md`, "Frames").
- **Delivery classes**: `durable` (stored by the server until acknowledged or expired)
  and `live_only` (only pushed to instances connected right now; refused with
  `recipient_offline` otherwise). Task results are always stored (`transport.md`
  section 5.1).
- **Policy**: the recipient device's local rule for an incoming message or task from a
  contact: `allow`, `ask` (the user decides) or `deny`, plus for tasks whether the user
  checks the result before it is sent. Policies are client behaviour and not part of the
  wire protocol; the task states `awaiting_approval` and `declined` and the events
  `policy_allow`, `policy_ask`, `policy_deny` report their outcome.
- **Connect window / connect code**: a short-lived rendezvous on the server for the
  connect flow; the code `name#RR-SSSS` has a server-visible routing part and four
  secret digits (`connect.md`).
- **Control plane**: the component that owns accounts, login, tokens and entitlements
  (`control-plane.md`). **Entitlements**: per-account limits carried in the access token.

Conventions in all documents: strings are ASCII unless stated, times are Unix
milliseconds (JWT claims: seconds), `||` is byte concatenation, hex is lowercase, enum
values are lowercase snake_case.

## Open items

Not specified yet, or deliberately left for a later version:

- Forward secrecy and deniability: items use static-key HPKE Auth plus a signature
  (`envelopes.md` section 1, `crypto.md` section 4). To be revisited together.
- File transfer: the payload kind `file_transfer` is reserved; results announce files with
  `filePending` only (`tasks.md`, "Payloads").
- Result acknowledgements: `ResultAck` is exported as a schema, but no version 1 payload
  kind or frame carries it.
- More routing digits in connect codes (`CONNECT_ROUTING_DIGITS`, `connect.md` section 2).
- A2A bridge: names are aligned but not adopted (`tasks.md`, "Naming").
- A frame announcing a server drain and its deadline (today a draining server closes
  connections with 1012 and clients simply reconnect).
- TODO (next protocol revision): a `state` field on the `task_lease` frame carrying the
  task's current state, so a worker sees it at every lease renewal. Today a `task_status` push that is
  lost (a message between the servers of a cluster) is only made up for at
  the next `welcome` or bus reconnect; with the state in every renewal a worker would
  notice a cancellation or a final state within one heartbeat.
- TODO: thread topics. A sender's agent gives a thread a short natural-language topic
  (for example "release of project X"), carried with the thread id inside the encrypted
  payload. The receiving side uses it to route the item to the session that works on
  that topic (the right project or folder) instead of whichever session is free.
  To be designed: who sets and changes the topic, how sessions declare what they work
  on, matching rules and fallbacks, and what the user sees when no session matches.
- TODO: out-of-band task approval. Approving a task request from the control plane's web
  dashboard (the user's own login, ideally with a fresh second factor) instead of a dialog
  in the harness, then sending the decision to the device. It is the only real barrier in
  harnesses whose agent can answer local dialogs (OpenCode runs an unsandboxed shell), and
  could be offered for every harness. Needs a protocol design for carrying the approval
  from the dashboard to the device without the server learning the task's content.
