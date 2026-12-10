# Client-server transport

Status: draft, protocol version 1. Implementation: `packages/protocol`
(`src/transport.ts`, schemas and signing helpers) and the relay server. JSON Schemas of the HTTP bodies: `schemas/device-info.json`,
`schemas/device-registration-request.json`, `schemas/contact-list.json`. Envelopes:
`envelopes.md`. Device keys and IDs: `crypto.md`. Versions: `versioning.md`.

All strings below are ASCII. All times are Unix milliseconds.

## 1. Overview

- A connected agent instance holds one WebSocket to the server (`GET /v1/connect`). It
  sends envelopes, receives envelopes addressed to its device, and acknowledges them.
- Device registration and the device directory use HTTP with JSON bodies under `/v1`.
- Every request carries the account token (`Authorization: Bearer <token>`), issued by
  the control plane and verified by the server against the issuer's keys.
- A token alone never authenticates a device. The WebSocket requires a signature by the
  device key over a server challenge; device-scoped HTTP requests are signed by the
  device key (section 6.2). A stolen account token cannot impersonate an existing
  device, but it can register a new device with a key of its own under the account
  (section 6.1): that device gets the account's server-attested handle. See
  `control-plane.md` section 7 ("New devices") for how control planes surface it.
- The server never decrypts envelopes; it reads the plaintext header (`envelopes.md`
  section 4) and checks the sender's signature with the key from its directory.

## 2. Frames

Each WebSocket message is one binary frame containing the deterministic CBOR
(`envelopes.md` section 2) of a map with a text key `t` (the frame type, matching
`^[a-z][a-z0-9_]{0,31}$`) and the fields below. Absent optional fields are omitted.
Text frames, non-canonical CBOR, non-maps and unknown fields are invalid.

Frame size limits (checked on the raw message, before any decoding):

- Before the handshake is complete (`hello`, `auth`): `PRE_AUTH_MAX_FRAME_BYTES`
  (4096). A maximal `hello` (token of `MAX_TOKEN_LENGTH` = 3584 characters) fits.
- Authenticated: min(`MAX_FRAME_BYTES`, server inline limit + 1024 + 16384), i.e. the
  largest envelope the server accepts (section 5.1 check 4) plus `FRAME_OVERHEAD_BYTES`.
- A larger frame gets `error` `invalid` and close 4400. Messages above `MAX_FRAME_BYTES`
  (= `MAX_ENVELOPE_BYTES` + 16384 = 1065984) are dropped by the WebSocket layer itself,
  which closes with 1009 and no `error` frame.

Client to server:

| `t`     | Fields                                                                                                           | When              |
| ------- | ---------------------------------------------------------------------------------------------------------------- | ----------------- |
| `hello` | `versions` (uint array, 1..32), `token` (text, 1..3584), `deviceId`, `instanceId` (UUIDv7), `interactive` (bool) | first frame       |
| `auth`  | `signature` (bytes, 64)                                                                                          | after `challenge` |
| `send`  | `envelope` (bytes, 1..`MAX_ENVELOPE_BYTES`), `ref` (text, 1..64 printable ASCII)                                 | connected         |
| `ack`   | `from` (sender device ID), `itemId`                                                                              | connected         |
| `ping`  | -                                                                                                                | connected         |

Server to client:

| `t`         | Fields                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------- |
| `challenge` | `nonce` (bytes, 32, random), `serverId` (text, 1..256)                                    |
| `welcome`   | `version` (negotiated), `deviceId`, `pending` (uint)                                      |
| `deliver`   | `envelope` (bytes)                                                                        |
| `sent`      | `ref`, `itemId`, `status` (`queued` or `pushed`)                                          |
| `error`     | `ref` (optional, echoes the `send`), `code` (ErrorCode), `message` (optional, fixed text) |
| `pong`      | -                                                                                         |

Other features add frame types for connected sessions: tasks (`task_*`, `tasks.md`,
"Frames"), connect windows (`cw_*`, `connect.md` section 4) and contacts
(`contacts_changed`, server to client only, section 6.3). Their names must not clash
with the types above. An unknown type from a client gets an `error` with code
`invalid`; the connection stays open. A client ignores server frame types it does not
know.

## 3. Handshake

```
client                                   server
  |-- hello {versions, token, deviceId, instanceId, interactive} -->|
  |                    version negotiation, token, device checks    |
  |<-------------------------- challenge {nonce, serverId} ---------|
  |-- auth {signature} --------------------------------------------->|
  |                    signature, state re-check, presence          |
  |<-------------------------- welcome {version, deviceId, pending} |
  |<-------------------------- deliver ... (pending items)          |
```

1. The client sends `hello` within `HELLO_TIMEOUT_MS` (10 s) of the socket opening.
2. The server picks the highest common version (`negotiateVersion`); none: error
   `unsupported_version`, close 4426.
3. The server verifies the token. Invalid or expired: `unauthorized`, close 4401.
   Control plane unreachable: `internal`, close 4503 (fail closed).
4. The account named by the token must exist on the server and the device must belong
   to it (an account of a deleted id is never recreated, so a token of a deleted account
   fails; with an external control plane an account is created by its first verified
   token, which may be the one in this `hello`); otherwise `unauthorized`, 4401. A suspended account or a revoked device:
   `forbidden`, 4403. (A token holder without the device key can therefore tell an
   active device of its own account from a revoked one; this reveals nothing about
   other accounts.)
5. The server sends `challenge` with a fresh 32-byte random nonce and its `serverId`
   (its public base URL, without trailing slash). Clients MUST compare `serverId` with
   the base URL of the server they meant to reach and close the connection without
   answering on a mismatch: otherwise a malicious server could relay another server's
   challenge.
6. The client answers with `auth` within `AUTH_TIMEOUT_MS` (10 s):

   ```
   signature = Ed25519-Sign(device signing key,
       deterministic CBOR of [ "collab-mcp/v1/connect-challenge", serverId, nonce, deviceId, instanceId ])
   ```

   The domain label separates it from envelope signatures and every other signature
   made by a device key. A bad signature: `unauthorized`, 4401.
7. The server re-checks device and account state and the connection limits (section
   3.1), registers the instance in presence (an older connection of the same device
   and instance is closed with 4409), sends `welcome` (`pending` = unexpired queued
   items for the device) and then delivers the pending items oldest first under flow
   control (section 5.3).

Any frame other than the expected one during the handshake: `invalid`, close 4400.
After the handshake, a `hello` or `auth` frame is answered with `error` `invalid` and the
connection stays open.
Every rejection sends one `error` frame before the close frame.

### 3.1 Connection limits

- Sockets that have not completed the handshake are capped server-wide
  (`COLLAB_MAX_PREAUTH_SOCKETS`, default 1024) and per client IP
  (`COLLAB_MAX_PREAUTH_SOCKETS_PER_IP`, default 32; IPv6 clients are grouped by /64;
  `X-Forwarded-For` counts only from `COLLAB_TRUSTED_PROXIES`). Over a cap the upgrade request is refused with HTTP 429
  (`rate_limited`); during shutdown with 503 (`internal`, "server shutting down").
  A `GET /v1/connect` that is not a WebSocket upgrade gets 426 (`invalid`) with the
  header `Upgrade: websocket`. A handshake lasts at most
  `HELLO_TIMEOUT_MS` + `AUTH_TIMEOUT_MS`.
- Authenticated connections: at most 16 per device (all instances) and 64 per account
  (all devices). A reconnect of an already connected instance replaces it and does not
  count twice. Over a limit the new connection is refused after `auth` with
  `rate_limited`, close 4429; existing connections are never evicted.

## 4. Keepalive and closing

- A client sends `ping` after `PING_INTERVAL_MS` (30 s) without sending any frame; the
  server answers `pong`. The server closes a connection that sent no frame for
  `IDLE_TIMEOUT_MS` (60 s) with `expired` / 4408.
- When the token's expiry passes, the server closes the connection (`expired`, 4401),
  however far in the future the expiry is; the client reconnects with a fresh token.
- Frame budget: every frame of an authenticated connection (any type, including `ack`
  and `ping`) takes one token from a per-connection bucket of 1000 frames refilled at
  100 frames per second. An empty bucket closes the connection (`rate_limited`, 4429).
  The bucket bounds the work per connection; the per-account send limit is in section
  5.1 check 3.
- Shutdown: the server stops accepting upgrades, closes sockets that are still in the
  handshake and then the authenticated connections with 1001, stops delivery, stops
  its background jobs and only then closes its database. A planned stop may drain
  first: connections are closed with 1012 and the client
  reconnects with its usual backoff (behind a load balancer, to another server).
- Revoking a device or suspending an account closes its connections with 4403 (and
  every later `send` re-checks both).

| Close code | Meaning                                                      |
| ---------- | ------------------------------------------------------------ |
| 1000       | normal                                                       |
| 1001       | server shutting down                                         |
| 1011       | internal error                                               |
| 1012       | server draining or restarting: reconnect                     |
| 4400       | malformed frame, text frame, frame not allowed in this state |
| 4401       | bad/expired token, unknown device, bad challenge signature   |
| 4403       | device revoked or account suspended                          |
| 4408       | hello, auth or idle timeout                                  |
| 4409       | replaced by a newer connection of the same device instance   |
| 4426       | no common protocol version                                   |
| 4429       | too many connections or frames (sections 3.1 and 4)          |
| 4503       | control plane unavailable                                    |

## 5. Delivery

### 5.1 `send`

The server checks, in order, stopping at the first failure (the `error` echoes `ref`):

| #   | Check                                                                                                                                                 | ErrorCode                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 1   | frame schema                                                                                                                                          | `invalid`                                                    |
| 2   | sending device not revoked, account active (else the connection is also closed, 4403)                                                                 | `forbidden`                                                  |
| 3   | rate limit: token bucket per account (all devices together), `rateLimitPerMinute`, and per device, `rateLimitPerDevicePerMinute` (token entitlements) | `rate_limited`                                               |
| 4   | envelope size <= min(`MAX_ENVELOPE_BYTES`, server inline limit + 1024, `maxMessageBytes`)                                                             | `payload_too_large`                                          |
| 5   | `verifyEnvelopeSignature` with the sender's registered signing key (structure, version, header, `from` = authenticated device, signature)             | as in `envelopes.md` section 8; `from` mismatch: `forbidden` |
| 6   | `to` is a non-revoked device that is a contact of the sender (unknown, revoked and non-contact give the same answer)                                  | `forbidden`                                                  |
| 7   | the recipient's directory entry supports the envelope version                                                                                         | `unsupported_version`                                        |

Then, for kinds `task_event` and `result`, the task engine checks that the item
belongs to a task between the two devices in the right direction, or registers a new
submission (`tasks.md`, "Server task engine"). It can answer `invalid` (a task item
without the header fields it needs; unreachable after check 5), `forbidden`, `conflict`,
`rate_limited` (too many active tasks) or `recipient_offline` (a live-only submission
that is rejected).

Then:

- `live_only`, kind `message`, `task_event` or `signal`: if no instance of the recipient device
  is connected, `recipient_offline`. Otherwise the envelope is pushed to every
  connected instance whose send buffer has room (section 5.3) and not stored; `sent`
  with `pushed`. If no connected instance has room: `rate_limited` ("recipient is
  busy"), nothing is delivered.
- `durable`, and every item of kind `result` regardless of class (results are stored
  even for live-only tasks, the sender may go offline meanwhile): checked against the
  recipient's queue quota (section 5.4; over quota: `quota_exceeded`, nothing stored),
  stored with an expiry, then handed to the delivery of every connected instance
  (section 5.3). `sent` with `pushed` if it was sent to at least one instance right
  away, else `queued` (recipient offline, or its delivery window is full).
- Expiry: now + request retention (kinds `message`, `task_event`), result retention
  (kind `result`) or signal retention (kind `signal`: receipts and signals, default 1
  day, never longer than the request retention), each capped by the token's
  `retentionDays`. `retentionDays` is at
  least 1: an entitlement of 0 makes the token invalid and the built-in setting
  `COLLAB_BUILTIN_RETENTION_DAYS=0` is rejected at startup ("no retention" is not
  supported; use live-only delivery instead).
- The server cannot read the payload, so `kind` and `deliveryClass` are the sender's
  claim: a sender can label any item `result` to have it stored and kept for result
  retention. The task engine (above) only accepts results of known tasks, and every
  stored item counts against the recipient's quota and the sender's share of it.

`sent.itemId` is the header's `itemId`.

### 5.2 Delivery semantics

- Item IDs are unique per sender device: the server keys stored items by (sender
  device, item ID). A resend of a stored item (same sender, same ID) is idempotent: the
  answer is `sent` with the stored item's status. The same ID to another recipient is a
  `conflict`.
- Durability: the server answers `sent` (and every other state change it reports,
  such as a revocation) only after the change is committed to disk in a way that
  survives a process crash, an OS crash and a power loss (SQLite WAL with
  `synchronous=FULL` in the reference server). A `queued` item is therefore not lost
  by a server restart, only by expiry or by a revocation, contact removal or account
  deletion.
- Delivery is at least once. A stored item is pushed again on every connect until the
  recipient acknowledges it, and after an ack a resend is a new item. Recipients
  deduplicate by (sender device ID, item ID) (`envelopes.md` section 9).
- `ack {from, itemId}` from the recipient device deletes the stored item immediately.
  Acks for unknown items, items of other recipients and live-only items are ignored
  without an answer.
- Expired items are deleted by a periodic sweeper and when the device connects; they
  are never delivered.
- Revoking a device makes every item queued for it undeliverable at once. The first
  1000 are deleted in the same transaction, the rest by the retention sweeper in
  bounded batches within the sweep interval (one large delete would stall the
  server). Items it sent stay queued for their recipients.

### 5.3 Flow control

Each authenticated connection has its own delivery window:

- The server keeps at most `DELIVERY_WINDOW_ITEMS` (32) stored items and
  `DELIVERY_WINDOW_BYTES` (4 MiB) of their envelopes delivered but not acknowledged on
  the connection (one item is always allowed, whatever its size). The next item is
  sent only after an `ack` frees credit.
- Independently, a `deliver` frame (stored or live-only) is sent only while the
  connection's send buffer stays at or below 5 MiB; otherwise delivery continues when
  the buffer drains. The server's backpressure limit (8 MiB, the connection is closed
  above it) is therefore never reached by deliveries, however large the queue.
- Stored items go out strictly oldest first (queue order: creation time, then sender
  device, then item ID); an item stored while the connection is open is sent after
  every older pending item. An item is sent at most once per connection; unacked items
  are sent again on the next connection.
- Clients MUST `ack` every delivered stored item once it is processed (or rejected,
  for example because `openEnvelope` failed), otherwise the window stays full and
  delivery on that connection stops. This includes items the client will never open:
  items of contacts it removed, of unverified contacts and of contacts that need
  reconnecting are acked and dropped unopened (the client may keep a metadata-only
  note "item from <device> dropped: <reason>", never the content). The only exception
  is an item from a sender the client does not know at all: it syncs its contact list
  (section 6.2) first and then handles the item as above. An ack of an item received on
  another instance of the same device also frees the credit on this connection.

### 5.4 Queue quota

- Each device has a quota on the envelope bytes queued for it: the `maxQueuedBytes`
  entitlement of its owner's token (`control-plane.md` section 3), default 256 MiB,
  `null` = no quota. The server records it at registration and on every connect of the
  device.
- One sender device may fill at most 25% of a recipient's quota.
- All devices of an account together have a quota: the `maxAccountQueuedBytes`
  entitlement, default 1 GiB, `null` = no quota, recorded like the device quota. This
  bounds what one account can keep stored between its own devices.
- The server keeps running totals per recipient device, per (recipient, sender) pair
  and per account, updated in the same transaction as every store, ack, expiry and
  purge, so the check costs the same for any queue length (the totals are recomputed
  from the queue at startup). Expired items count until the sweeper deletes them.
- A `send` that would exceed any of these limits gets `quota_exceeded`; nothing is stored. The
  sender may retry once the recipient has drained its queue. A resend of an item that is
  already stored is still answered idempotently.

### 5.5 Group frames

Group chats (`groups.md`) add frames for the relay's MLS delivery service. Schemas:
`packages/protocol/src/group-frames.ts`.

| Frame (device -> relay) | Fields                                                    | Relay                                                                       |
| ----------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------- |
| `group_create`          | groupId, groupInfo (epoch 0, the creator alone), ref      | starts the group's public state and roster                                  |
| `group_commit`          | groupId, epoch, commit, groupInfo, welcome?, ref          | checks the commit (rules, epoch), stores it for every roster device         |
| `group_proposal`        | groupId, epoch, proposal (a SelfRemove), ref              | checks and keeps it; stops delivering to the leaving device                 |
| `group_send`            | groupId, epoch, itemId, message (MLS PrivateMessage), ref | one copy per other roster device; a resend of the itemId is stored once     |
| `group_commit_failed`   | groupId, epoch                                            | tells the admins; repeated reports block the committer's commits; no answer |

The relay answers `group_accepted` (ref, groupId, the epoch afterwards) or an `error`
frame with the ref: `conflict` (stale epoch: the client processes the winning commit
and retries), `forbidden` (the membership rules), `not_found` (unknown group, or the
sender is not in the roster), `rate_limited`, `payload_too_large`.

A resync is a `group_commit` (an external commit) without a Welcome. A `group_send` on an
epoch more than 2 behind the group's is refused with `conflict` (the client re-encrypts).
Group items are queue items: they count against the delivery window (5.3) and are acked
with the transport `ack` frame (`from`: the item's sender).

`group_item` (relay -> device) carries one stored item: groupId, a server item id,
kind (`commit`, `welcome`, `proposal`, `message`, `gap`, `commit_failed`), epoch, the
uploading device, its time, and the MLS bytes (none for `gap` and `commit_failed`). Items
of a group are delivered in order, commits before the application messages of their
epoch, and stay stored until the device acks them.

Quotas: unlike `send` (5.4: refused when over quota), `group_send` is stored per
recipient: a recipient whose queue is full, or whose share for this sender is used up,
misses the item and later gets a `gap` item with the count. Rate limits count every
copy. Commits, proposals and Welcome messages are never refused for a full queue, so a
full queue never desynchronizes a device; they are limited by a per-device handshake
rate instead (`groups.md`, "Handshake rate").

Group HTTP endpoints (device-authenticated, members of the group only; 404 otherwise):
`GET /v1/groups/:id/info` (the latest GroupInfo, for resyncs) and
`GET /v1/groups/:id/devices` (the roster with the attested handle and revocation state
of each device; a label source only, never the basis for accepting a leaf).

## 6. HTTP API

JSON bodies. Byte strings are unpadded base64url (32-byte keys: 43 characters, 64-byte
signatures: 86 characters). Errors are `{ "code": ErrorCode, "message"?: text }`
(`ProtocolError`), with status 400 `invalid` (or `unsupported_version`), 401
`unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 413
`payload_too_large`, 426 `invalid` (`GET /v1/connect` without a WebSocket upgrade,
section 3.1), 429 `rate_limited`, 503 `internal` (control plane unavailable, or the server
is shutting down).
Request bodies above the server inline limit + 64 KiB are refused (413) before they
are buffered completely.

### 6.1 Account-authenticated: `POST /v1/devices`

`Authorization: Bearer <token>`. Body `DeviceRegistrationRequest`:
`{ signingPublicKey, encryptionPublicKey, displayName (1..64 bytes, single line),
supportedVersions, timestamp (Unix ms), proof }` with

```
proof = Ed25519-Sign(device signing key,
    deterministic CBOR of [ "collab-mcp/v1/device-registration", serverId, accountId, deviceId,
                            encryptionPublicKey, displayName, supportedVersions, timestamp ])
```

`serverId` is the server's public base URL (the `challenge.serverId` of section 3),
`supportedVersions` the array exactly as in the body, `timestamp` the body's value.

- The server derives `deviceId` from `signingPublicKey` (`crypto.md` section 2) and
  verifies the proof against its own `serverId` and the token's account; a bad proof or
  a timestamp more than 5 minutes from the server time: 401. The proof binds the device
  to the server and the account, proves possession of the signing key and covers every
  stored field, so the account token alone cannot register or change a device.
- `supportedVersions` is intersected with the versions the server supports; the
  directory lists only those. No common version: 400 `unsupported_version`.
- The same device with the same keys and account again: 200 with the directory entry
  (display name and supported versions are updated from this fresh, signed request).
  A revoked device: 403.
- The device ID already registered with other keys, or under another account, or
  registered before by a deleted account with another key: 409. For this the server
  keeps, for every device ever registered, only SHA-256("collab-mcp/v1/device-id-registry"
  || deviceId) and SHA-256(signingPublicKey), never the ID, account or time. Since the
  ID is derived from the key, this binding only matters against a forged ID/key pair.
- New device: at most 20 new devices per account within 24 hours (revoked ones count),
  else 429 `rate_limited`; this bounds register/revoke loops. Then the control plane
  decision hook `canRegisterDevice` (fail closed) and the token's `maxDevices`
  (non-revoked devices of the account) apply (403). On success the device and the
  `device.registered` event are written in one transaction: 201 with the `DeviceInfo`.

### 6.2 Device-authenticated requests

Bearer token plus three headers:

| Header               | Content                                        |
| -------------------- | ---------------------------------------------- |
| `X-Collab-Device-Id` | device ID (must belong to the token's account) |
| `X-Collab-Timestamp` | Unix ms, within 5 minutes of the server time   |
| `X-Collab-Signature` | base64url Ed25519 signature                    |

```
signature = Ed25519-Sign(device signing key,
    deterministic CBOR of [ "collab-mcp/v1/device-request", serverId, METHOD, path, timestamp, deviceId ])
```

`serverId` is the server's public base URL, so a signed request cannot be replayed to
another server. `METHOD` is uppercase, `path` the request path without query string.
The signature covers neither the query string nor the body: the endpoints below use
neither, and an endpoint that needs them must sign a body hash in a new structure with
its own label (`envelopes.md` section 7.1). Wrong or missing headers, a stale timestamp
or a bad signature: 401. A revoked device: 403. Requests within the skew window can be
replayed to the same server; the endpoints below are read-only or idempotent. (Only the
server itself or a TLS-terminating proxy sees a signed request; a replayed contact removal
within the window could remove a link made again in the meantime, which such a party can
do anyway.)

| Request                   | Response                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /v1/devices/self`    | own `DeviceInfo`                                                                          |
| `GET /v1/devices/:id`     | `DeviceInfo` of the device itself or of a contact; 404 for any other device (no oracle)   |
| `GET /v1/contacts`        | `ContactList`: `{ contacts: [{ device: DeviceInfo, sameAccount, createdAt, link }] }`     |
| `DELETE /v1/devices/self` | 204; the device is revoked (`device.revoked` event), its queue purged, connections closed |
| `DELETE /v1/contacts/:id` | 204; the contact is removed (below); 404 for itself, any non-contact and unknown devices  |

`DeviceInfo = { deviceId, signingPublicKey, encryptionPublicKey, displayName,
supportedVersions, revoked }`. `sameAccount` is a server hint only; the own-device
label is confirmed by the user. `link` is `vouched` when the control plane created the
contact (admin API, `contact_vouches`), otherwise `connect` (optional for older servers;
absent means `connect`).

Clients MUST NOT trust keys only because they appear in the contact list: the server
could list any device with keys of its choice. A contact is trusted (sending, opening,
policy, own-device label, name lookup) only when its keys were pinned by the connect flow
(PAKE), or, as the single exception, when the device is configured locally to trust
control-plane vouches AND the link is `vouched`. That setting is never taken from the
server (not from discovery, not from the contact list) and is off by default. A
deployment that starts the client from a trusted parent process may fix it in the
client's environment (`COLLAB_TRUST_CONTROL_PLANE_VOUCHES`, client documentation); that
is still a local setting, never one the server sends. The
`link` flag alone gives no protection against a malicious server; the local opt-in is
the security boundary. Every other listed contact is unverified: shown to the user as
"unverified, connect with a code" and not used for anything. Its items are acked and
dropped unopened (section 5.3): they are lost, and the sender must send again after
the users connected with a code (or after the user opted in to vouches).

Removing a contact (`DELETE /v1/contacts/:id`) is a block. In one transaction the
server deletes the contact between the two devices (in both directions, and its vouch),
deletes every item queued between them in either direction, cancels their active tasks
(reason `contact_removed`, `tasks.md` "Removed contacts") and emits `contact.removed`
with `by: "device"` (`control-plane.md` section 7); then it pushes `task_status` of the cancelled tasks to
both devices. From then on a `send` between them is `forbidden` (section 5.1 check 6)
until they connect again with a code (or the control plane links them again). Clients
call it when the user removes a contact, after marking the contact removed locally; a
404 means the server no longer has the contact, so a retry is safe.

### 6.3 Contact changes seen by the other device

The server sends `{ t: "contacts_changed" }` (no other fields) to every connected
instance (on any server of a cluster) of a device whose contact list changed without
its doing:

- after a device removed a contact (section 6.2): to the removed device;
- after the control plane created a vouched contact (`POST /admin/v1/contacts`) or
  removed a contact (`DELETE /admin/v1/contacts/:deviceA/:deviceB`,
  `control-plane.md` section 6): to both devices.

The frame carries no data: the server tells
the device nothing it could not read from `GET /v1/contacts`. On receiving it, a client
syncs its contact list (rate limited; a malicious server can only make it sync). An
instance that was offline syncs at its next `welcome`, as always. A notice that
arrives while a sync is in flight (whose list may predate the removal) makes the client
sync once more after it. A trusted contact (keys pinned by a connect, or vouched) the
server no longer lists is marked removed by the other side (client status `removed`,
reason `server_missing`). The client cannot tell why the server dropped it (the other
side removed this device, or their device or account is gone), so it shows it as "no
longer reachable" and claims no intent. An unverified contact the server stops listing
is hidden, as before. Such a contact is never trusted again by the server's list alone:
if the server lists the same device again (even with the pinned keys), it comes back as
unverified (or vouched, under the local vouch opt-in), and only a new connect code
restores it.

`send` keeps answering `forbidden` for a former contact, with no distinct error code
(check 6 gives the same answer for unknown, revoked and non-contact devices, no
oracle). A client that gets `forbidden` for a contact it still holds as active syncs
its contact list (a sync that starts after the refusal, not one already in flight); if
the contact is gone from it, the send is reported as `contact_removed` ("<name> is no
longer reachable (they removed you, or their device was deleted); reconnect with a new
connect code"), not as a bare `forbidden`.

## 7. Privacy and logging

The server logs no envelope, payload, token, key or header content, and no device or
item IDs in the request log; only coarse metadata (route pattern, status, counts).
Usage is reported to the control plane as `usage` events per account and hour
(messages and bytes), never per message.
