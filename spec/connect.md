# Connect windows

Status: draft, protocol version 1. Implementation: `packages/protocol`
(`src/connect.ts`: codes, PAKE input encodings, frame schemas) and the relay server. PAKE: `pake.md`. Frames and errors: `transport.md`.
Hooks and events: `control-plane.md`. Test vectors: `test-vectors/connect.json`.

All strings below are ASCII unless stated. All times are Unix milliseconds.

## 1. Overview

Two devices become contacts with a short one-time code that one user reads out to the
other, for example `bob#25-8741`:

- The window owner (Bob, the responder in CPace terms) opens a connect window on the
  server with the routing part `bob#25` and tells the code to the other user.
- The typer (Alice, the initiator) types the code. Her device joins the window with the
  routing part and runs CPace with Bob's device through the server, using the 4 secret
  digits as the password.
- The server asks the control plane (`canConnect`) when the typer joins, and again at
  the end.
- After a successful run each device shows the peer's identity (section 5, "What the
  user confirms"); both users accept; the server creates the contact.

The server sees the routing part only. It never sees the secret digits in any form
(also not hashed), so it cannot make the devices accept keys of its choosing; it can make
one online guess per window (`pake.md`, "Security argument").

## 2. Codes

```
code         = name "#" routing-digits "-" secret-digits     e.g. bob#25-8741
routing code = name "#" routing-digits                       e.g. bob#25   (server-visible)
name         = 1*32 ( "a"-"z" / "0"-"9" / "." / "_" / "-" )
routing-digits = 2 DIGIT
secret-digits  = 4 DIGIT                                     never sent to the server
```

- Folding (`foldConnectText`): Unicode NFKD, lowercase, combining marks (`\p{M}`)
  removed, then this table for letters that do not decompose: sharp s -> `ss`, ae
  ligature -> `ae`, oe ligature -> `oe`, o with stroke -> `o`, l with stroke -> `l`,
  d with stroke and eth -> `d`, thorn -> `th`, dotless i -> `i`, h with stroke -> `h`,
  t with stroke -> `t`, kra -> `q`, eng -> `n`; then NFC. Nothing else is removed.
- Name from a display name (`connectNameFromDisplayName(displayName, deviceId)`): fold,
  remove every character outside `[a-z0-9._-]`, remove leading and trailing `.`, `_`,
  `-`, cut to 32 characters (and trim again). Examples: `Xavier Bolloc` ->
  `xavierbolloc`, `Juergen` with u-umlaut -> `jurgen`, `Lukasz` with l-stroke ->
  `lukasz`, `Strasse` with sharp s -> `strasse`.
- Name of a device's own codes (client choice, `connectCodeName`): from the account
  handle when the client knows it (the `handle` claim of its access token,
  `control-plane.md` "Handles"), with the same rules as a display name; otherwise from
  the device display name. So alice's devices show codes like `alice#97-0958`. The name
  is only a routing hint; the server does not check it.
- Fallback (`fallbackConnectName`): if nothing is left (for example a Cyrillic, Greek or
  CJK display name), the name is `d` plus the first 20 bits of the device ID in
  lowercase base32 (`a`-`z`, `2`-`7`), e.g. `dpx3t`. It is derived from the device, so
  such devices do not share one namespace. Names are not unique and are not checked by
  the server against any account data.
- Generation (`generateConnectCode`): routing and secret digits are uniformly random
  (bytes >= 250 are rejected, the rest taken mod 10) from a cryptographic RNG.
- Parsing typed input (`parseConnectCode`): fold (as above, so a typed `Juergen` with
  u-umlaut matches the folded `jurgen`), remove all whitespace, then the input must match
  `name#RR-SSSS` exactly, the dash being optional. So `Bob # 25 - 8741`, `BOB#258741`
  and full-width digits parse; anything else (a missing digit, other separators,
  characters outside the name alphabet after folding) is rejected rather than corrected.
  `normalizeRoutingCode` applies the same rules to a routing code.
- The number of routing digits is one protocol constant (`CONNECT_ROUTING_DIGITS`, now
  2); all patterns derive from it, so it can be raised later.
- Frames carry the canonical routing code only (`^[a-z0-9._-]{1,32}#[0-9]{2}$`);
  clients normalize before sending (`normalizeRoutingCode`). The server rejects any
  other form with `invalid`, so `Bob#25` and `bob#25` can never be two windows.
- Uniqueness: a routing code is unique among active windows (open and unexpired, or
  joined). On `conflict` the owner's client picks new routing digits (and may keep the
  secret digits) and opens again, at most a few times (conflicts are limited, section
  6), then tells the user. With 2 routing digits a name has 100 codes.

## 3. PAKE inputs

CPace (`pake.md`) with:

| Input | Bytes                                                                                                      |
| ----- | ---------------------------------------------------------------------------------------------------------- |
| PRS   | `connectSecretToPassword(secretDigits)` (the 4 digits as ASCII)                                            |
| sid   | CBOR `["collab-mcp/v1/connect-sid", windowId]`                                                             |
| CI    | CBOR `["collab-mcp/v1/connect-ci", routingCode, typerDeviceId, ownerDeviceId]` (initiator first)           |
| AD    | CBOR `["collab-mcp/v1/connect-ad", deviceId, signingPublicKey, encryptionPublicKey, displayName]` per side |

CBOR is the deterministic encoding of `envelopes.md` section 2. `windowId` is the
server-assigned UUIDv7 of the window (unique per run; one run per window). `routingCode`
is the canonical routing code. `deviceId`s are device IDs (`crypto.md` section 2). In
the AD, the keys are the 32-byte Ed25519 signing and X25519 encryption public keys
(byte strings) and `displayName` is the device display name (1..64 bytes, single line,
as at registration).

- The typer learns `windowId` and `ownerDeviceId` from `cw_join_ok`; the owner learns
  `typerDeviceId` from `cw_joined`. A server that lies about either only makes the two
  CI (or sid) values differ, and the run fails.
- Peer AD check after a successful run (`checkPeerConnectAd`), all mandatory; any
  failure aborts the window with `possible_interception`:
  1. strict parse: canonical CBOR, an array of exactly 5 items, the label, a valid device
     ID, keys of exactly 32 bytes, a valid display name, nothing else;
  2. the device ID is derived from the signing key;
  3. the peer AD is not the own AD and the peer device ID is not the own device ID;
  4. the peer device ID equals the peer device ID used in CI.
- Each device builds its own AD with `encodeConnectAd`, which refuses an AD whose
  device ID does not match the signing key. `checkPeerConnectAd` throws if the own AD
  does not parse (a local bug, not a peer failure).
- sid comes from the server-chosen window ID alone. CPace keys stay unique because
  each run uses fresh scalars, but the devices, not the server, must make sure a sid is
  never used twice: a device never starts a second CPace run (in either role) for a
  window ID it has used before (it remembers used IDs at least for the window TTL plus
  both run timeouts) and checks that every `cw_*` frame of a run carries that run's
  window ID.

## 4. Frames

WebSocket frames as in `transport.md` section 2 (binary, deterministic CBOR maps, `t`
plus fields, unknown fields invalid). Byte fields are CBOR byte strings.
`windowId` is a UUIDv7, `msgA`/`msgB` are CPace wire messages of 35..4131 bytes,
`tagA`/`tagB` are 64-byte confirmation tags. `serverHost` is the host (and port, if
any) of the server's public URL in lowercase, e.g. `collab.example`; this server always
sends it (the schema keeps it optional), and a client may prefer the host it is
configured with. The handle fields
(`ownerHandle`, `typerHandle`, `peerHandle`) are the server-attested handle of the
peer's account (`[a-z0-9._-]{1,32}`, `control-plane.md` "Handles"); absent if the
account has no handle.

Client to server:

| `t`          | Fields                                                     | Sender | When                     |
| ------------ | ---------------------------------------------------------- | ------ | ------------------------ |
| `cw_open`    | `routingCode`                                              | owner  | any time                 |
| `cw_join`    | `routingCode`                                              | typer  | any time                 |
| `cw_start`   | `windowId`, `msgA`                                         | typer  | after `cw_join_ok`       |
| `cw_respond` | `windowId`, `msgB`, `tagB`                                 | owner  | after `cw_joined`        |
| `cw_confirm` | `windowId`, `tagA`                                         | typer  | after verifying Tb       |
| `cw_accept`  | `windowId`                                                 | both   | after the confirm step   |
| `cw_reject`  | `windowId`                                                 | both   | after the confirm step   |
| `cw_abort`   | `windowId`, `reason` (`possible_interception`/`cancelled`) | both   | any time (see section 5) |

Server to client:

| `t`            | Fields                                                                                      | To    |
| -------------- | ------------------------------------------------------------------------------------------- | ----- |
| `cw_opened`    | `windowId`, `routingCode`, `expiresAt`                                                      | owner |
| `cw_join_ok`   | `windowId`, `routingCode`, `ownerDeviceId`, `ownerHandle` (optional), `serverHost`          | typer |
| `cw_joined`    | `windowId`, `msgA`, `typerDeviceId`, `typerHandle` (optional), `serverHost`                 | owner |
| `cw_responded` | `windowId`, `msgB`, `tagB`                                                                  | typer |
| `cw_confirmed` | `windowId`, `tagA`                                                                          | owner |
| `cw_done`      | `windowId`, `peerDeviceId`, `sameAccountHint` (bool), `peerHandle` (optional), `serverHost` | both  |
| `cw_failed`    | `windowId`, `reason`, `message` (optional, <= 200 bytes)                                    | both  |

Errors use the transport `error` frame with `ref` = the frame's `routingCode`
(`cw_open`, `cw_join`) or `windowId` (all others). A `ref` is echoed only if it is a
valid window ID or canonical routing code; anything else (for example a full code with
the secret digits) is never echoed, and `ref` is then absent.

| Situation                                                                                                         | `code`         |
| ----------------------------------------------------------------------------------------------------------------- | -------------- |
| frame schema (including a non-canonical routing code)                                                             | `invalid`      |
| `cw_join` on a window of the same device                                                                          | `invalid`      |
| rate limit, too many active windows, too many failed joins or conflicts (section 6)                               | `rate_limited` |
| `cw_open`: hook `canOpenConnectWindow` denied (`message` = the hook's reason)                                     | `forbidden`    |
| `cw_join`: hook `canConnect` denied the pair (`message` = the hook's reason); the window stays open               | `forbidden`    |
| `cw_open`: owner device revoked or account not active                                                             | `forbidden`    |
| `cw_open`: routing code in use                                                                                    | `conflict`     |
| `cw_join`: no such open window, already joined, owner instance offline, or owner inactive (one answer, no oracle) | `not_found`    |
| windowed frame: no run in progress, or the sender is not one of its two connections                               | `not_found`    |

An `error` never changes a window: a frame from a non-participant, or a malformed
frame, is refused and the run continues (it still ends by its timeout). Hook reasons
(`message` of `forbidden` and of `cw_failed` `denied`) are sanitized by the server:
control, format and separator characters become spaces, runs of spaces collapse, and
the text is cut to 200 UTF-8 bytes on a code point boundary (`sanitizeConnectMessage`).

`cw_failed.reason`:

| Reason                  | Cause                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `possible_interception` | a client reported a CPace abort, a wrong tag or a bad peer AD (`cw_abort`)                                                                 |
| `cancelled`             | `cw_abort` with `cancelled` (also the owner cancelling an open window)                                                                     |
| `rejected`              | a user did not confirm the peer identity (`cw_reject`)                                                                                     |
| `timeout`               | key exchange not done 60 s after the join, or users did not both accept 5 min after it                                                     |
| `disconnected`          | a socket of either side closed during the run (any reason, including replacement)                                                          |
| `protocol_error`        | a frame out of order, in the wrong role, or a second accept; or the server could not complete the window (closed elsewhere, storage error) |
| `denied`                | hook `canConnect` denied (`message` = its reason), or a device/account became inactive                                                     |
| `expired`               | an open window reached its expiry (owner only, if its opening instance is online)                                                          |

Clients show every `cw_failed` for a joined window as "connection failed, possible
interception, generate a new code" (`pake.md`, connect-flow requirements): the server
cannot tell an attack from a network problem, and neither can the clients. The only
exceptions:

- a `cancelled` that this device itself sent (`cw_abort`). A `cancelled` from the peer
  is shown with the warning: an attacker who guessed wrong cancels to hide it.
- a `timeout` after this device completed its key exchange step (the typer sent
  `cw_confirm`, the owner verified `tagA`): the PAKE already succeeded, so the device
  may show "the other side did not confirm in time" without the interception wording.
- `expired` and the owner's `cancelled` on a window nobody joined.

## 5. Flow and window states

```
owner (responder)               server                               typer (initiator)
 |-- cw_open {routingCode} ------>|  checks, hook canOpenConnectWindow |
 |<- cw_opened {windowId,...} ----|  state: open                       |
 |       (code read out)          |                                    |
 |                                |<--------- cw_join {routingCode} ---|
 |                                |  hook canConnect, deny: forbidden  |
 |                                |  open -> joined (CAS, one joiner)  |
 |                                |--- cw_join_ok {windowId, owner} -->|
 |                                |<------- cw_start {windowId, msgA} -|
 |<- cw_joined {msgA, typer} -----|                                    |
 |-- cw_respond {msgB, tagB} ---->|                                    |
 |                                |---- cw_responded {msgB, tagB} ---->|  verify Tb
 |                                |<-------- cw_confirm {tagA} --------|
 |<- cw_confirmed {tagA} ---------|                                    |
 |  verify Ta                     |                                    |
 |  user confirms peer identity   |               user confirms peer identity
 |-- cw_accept ------------------>|<---------------------- cw_accept --|
 |                                |  canConnect again, contact created |
 |<- cw_done {peer, hint} --------|  state: used  ---- cw_done ------->|
```

States (table `connect_windows`):

```
open --join--> joined --both accepted, hook allows--> used
open --TTL--> expired
open --owner cw_abort--> failed
joined --any failure (section 4 reasons)--> failed
```

- `cw_open`: the server checks, in order: frame schema; rate limits; hook
  `canOpenConnectWindow({ owner: { deviceId, accountId } })` (fail closed); owner device
  not revoked and account active; active-window limits; routing code free. The window
  is bound to the opening connection's device and instance (`owner_instance`); that
  instance holds the secret digits. Lifetime: `COLLAB_CONNECT_WINDOW_TTL_SECONDS`
  (default 600 s).
- `cw_join`: the server checks, in order: frame schema; rate limits; failed-join limit;
  the window must be open and unexpired, owned by another device, the owner's opening
  instance must be connected and the owner device and account active; hook
  `canConnect({ from: typer, to: owner, sameAccount })` (fail closed). A deny answers
  `forbidden` with the hook's reason and does not touch the window. After the hook the
  server checks everything again (same window, same owner connection, both devices
  active). The join is a compare-and-set open -> joined, so there is never a second
  joiner; a join on a joined window is refused with `not_found` and changes nothing. A
  refused join does not consume the window. A successful join does: from now on, the
  window ends as `used` or `failed`, never open again.
- The run is bound to exactly two connections: the owner's opening instance connection
  at join time and the typer's joining connection. The server relays exactly one
  `msgA`, one (`msgB`, `tagB`) and one `tagA`, in this order, and only from the right
  side. It does not inspect the PAKE messages.
- Timers: the key exchange (join until the server relayed `tagA` to the owner) must
  finish within `CONNECT_EXCHANGE_TIMEOUT_MS` (60 s; no user input is needed). Then the
  users have `CONNECT_CONFIRM_TIMEOUT_MS` (5 min) to confirm and accept. Either timer
  fails the run with `timeout`.
- Accept: each side sends `cw_accept` only after its CPace step succeeded and its user
  confirmed the peer's identity: the typer after sending `cw_confirm`, the owner after
  verifying `tagA`. When both accepted, the server calls `canConnect` again (fail
  closed), re-checks both devices and accounts, and in one transaction marks the window
  `used`, creates the contact (`sameAccount` stored as a hint) and emits
  `contact.created`. If the two devices already are contacts, the record is kept and no
  event is emitted; both still get `cw_done`. If the window cannot be completed (it is
  no longer joined, or the transaction fails), both get `cw_failed` `protocol_error`.
- `sameAccountHint` is a server hint only. A client labels the peer as an own device
  only after its user confirmed it (`README.md`, "Trust levels").
- Owner cancel: `cw_abort` on an open window by its owner device closes it as `failed`
  (`cw_failed` `cancelled` to the sender and, if another instance sent it, also to the
  opening instance, which shows the code). During a run, `cw_abort` by either
  participant fails the run with the given reason for both.
- A disconnect of the owner's instance while the window is still open does not close
  it (the user may have read the code out already); joins are refused until that
  instance reconnects, and the window expires as usual.
- Server restart: run bindings are in memory. A joined window without a run cannot
  finish and is failed by the sweeper (it runs at startup).

What the user confirms:

- The device keys and device display name of the peer come from its AD and are verified
  by the PAKE: the peer knew the code. The display name is chosen by the peer itself.
- The handle (`ownerHandle`/`typerHandle`/`peerHandle`) and `serverHost` are attested
  by the server, not by the PAKE: a malicious server could lie about them, but not about
  the keys.
- Clients show both, for example `alice@collab.example (device "Alice laptop",
  ab12 cd34)`: handle and server host, the peer's device display name and a short
  fingerprint of its device ID. Without a handle, the device part alone.

Client requirements (the server cannot enforce these):

1. Never start a second CPace run for a window ID used before (section 3), and drop
   any `cw_*` frame whose `windowId` is not the current run's.
2. On `cw_done`, check that `windowId` is the run's and that `peerDeviceId` equals the
   peer device ID verified by the PAKE (from the peer AD, `checkPeerConnectAd`);
   otherwise treat it as a failure with the warning. Store the contact and pin its keys
   only after a matching `cw_done`.
3. Losing one's own connection during a run (after `cw_join_ok` or `cw_joined`) is a
   failed run with the warning, and the code is consumed: no rejoin, no retry; the user
   generates a new code.
4. Show a `cancelled` sent by the peer with the warning (section 4); only a cancel this
   device sent itself is shown as a plain cancel.
5. After a few `conflict` answers in a row, stop and tell the user instead of running
   into the conflict limit.

## 6. Limits and abuse

| Limit                                    | Value                                        | Answer         |
| ---------------------------------------- | -------------------------------------------- | -------------- |
| active windows per owner device          | 3                                            | `rate_limited` |
| active windows per account (all devices) | 10                                           | `rate_limited` |
| `cw_open` per device / per account       | 10 / 30 per minute                           | `rate_limited` |
| `cw_join` per device / per account       | 6 / 20 per minute                            | `rate_limited` |
| failed joins (`not_found`, `forbidden`)  | 5 per 10 minutes, per device and per account | `rate_limited` |
| `cw_open` answered `conflict`            | 5 per 10 minutes, per device and per account | `rate_limited` |
| key exchange after the join              | 60 s                                         | `timeout`      |
| confirmation after the key exchange      | 5 min                                        | `timeout`      |

Rate limits are token buckets in memory; when the account bucket refuses, the token
taken from the device bucket is given back (in a cluster each server allows its share). The failure limits are counters in the database, shared by
every server and kept over restarts: fixed windows of 10 minutes, a failure counting
in its window and the next one (so for 10 to 20 minutes). Once a device or account
reached a failure limit, every `cw_join` (or `cw_open`) is refused until its failures
have aged out, even for a code that exists.

Cost of a scan: a name has 100 routing codes. An account gets 5 misses per 10 minutes,
so finding one live window of a known name takes on average about 50 misses, i.e.
about 100 minutes per account, while the window lives 10 minutes. Probing with `cw_open`
(a `conflict` reveals an active code without touching it) has the same budget. A join
that hits burns the window as `failed`, visible to the owner, and gives one online guess
of the secret digits (1 in 10000). Squatting a name (`alice#00..99`) needs many accounts
(active-window limits).

## 7. Retention and privacy

- A window row records routing code, owner device and instance, peer device, state and
  times. Closed windows (`used`, `failed`, `expired`) are deleted by the sweeper one
  hour after closing; the contact and the `contact.created` event remain the record of
  the connection.
- Deleting an account deletes its devices' windows (cascade).
- The server logs only reasons and the same-account flag, no codes, ids or PAKE data.

## 8. Group connect windows

An admin of a group opens a window for the group (`groups.md`, "Joining"):
`cw_open` carries `groupId`, and `cw_join_ok` passes it to the typer. The server checks
on `cw_open` that the opening device is in the group's roster (`not_found` otherwise);
the members check that it is an admin (the relay does not know who is). Differences from
a contact window:

- CI is CBOR `["collab-mcp/v1/group-connect-ci", routingCode, typerDeviceId,
  ownerDeviceId, groupId]`; a server that lies about the group fails the run.
- Data: after the server relayed `tagA` to the owner, each side sends exactly one
  `cw_data` (relayed to the other as `cw_data_relayed`), in this order:
  1. the owner sends the invitation (`GroupConnectInvite`: group id, name, the person id
     for the joiner, member count and handles);
  2. the typer shows it to its user; if the user agrees, it sends its key package
     (`GroupConnectJoin`).

  Each is HPKE Auth (`crypto.md` section 4) from the sending device to the peer's device
  keys verified by the PAKE, `enc || ciphertext` of the deterministic CBOR of the
  object, at most 32 KiB, with AAD CBOR `["collab-mcp/v1/group-connect-data",
  windowId, groupId, direction]` (`owner` or `typer`). The server relays exactly one
  `cw_data` per direction, the owner's first and only after `tagA`, and fails the run
  with `protocol_error` on any other; the 5-minute confirmation timer covers them.
- `cw_accept` is refused (`protocol_error`) until both `cw_data` were relayed. When both
  accepted, the server marks the window `used` and sends `cw_done`; it creates no
  contact. The owner's device then adds the joiner with a commit; the relay delivers the
  Welcome to the added device.
- One join per window, as for contacts.
- Frames: `cw_open` and `cw_join_ok` gain the optional `groupId`; `cw_data` (client:
  `windowId`, `data`) and `cw_data_relayed` (server: `windowId`, `data`) are new.
  Schemas: `packages/protocol/src/connect.ts` and `group-frames.ts`.
