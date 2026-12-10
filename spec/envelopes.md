# Envelopes and deterministic CBOR

Status: draft, protocol version 1. Implementation: `packages/protocol` (`src/cbor.ts`,
`src/envelope.ts`, `src/replay.ts`). This document is normative for any
reimplementation. Test vectors: `test-vectors/envelopes.json`. JSON Schema of the header:
`schemas/envelope-header.json`. Version policy: `versioning.md`.

All strings below are ASCII. `||` is byte concatenation. Hex is lowercase. Cryptographic
primitives (device keys, device IDs, Ed25519, HPKE Auth) are specified in `crypto.md`.

## 1. Purpose

An envelope carries one item (message, task event, receipt or signal) from one sender
device to one recipient device through the relay server.

- The server sees only the plaintext header (routing, retention, delivery class, task
  bookkeeping) and never the payload.
- The payload is encrypted to the recipient device with HPKE Auth mode, which also
  authenticates the sender device's encryption key to the recipient.
- The header is bound to the ciphertext (it is the HPKE AAD), so a relabelled or
  redirected envelope does not decrypt.
- The sender device signs header, `enc` and ciphertext with Ed25519. This defends
  against HPKE Auth key-compromise impersonation (an attacker holding the recipient's
  X25519 key can forge HPKE Auth ciphertexts "from" anyone, but cannot sign) and lets
  any holder of the sender's signing public key (for example the server, which has the
  device directory) check authenticity without decrypting.

Envelopes are deliberately non-deniable. Because the signature is made with the sender
device's long-term key over the plaintext header and the ciphertext, anyone holding an
envelope (the server, its backups, whoever obtains a leaked database) can prove to a third
party that the sender device sent an item of a given kind and size to the recipient device
at `createdMs`, and the recipient can make the content itself attributable by revealing
the decryption. HPKE Auth alone would have been deniable. This is an accepted trade-off:
it buys the KCI defense above and auditability of agent tasks (who asked an agent to do
what). It will be revisited together with forward secrecy; the known alternatives are
signing inside the ciphertext (dropping server-side verifiability) or a deniable AKE.

## 2. Deterministic CBOR

All CBOR in envelopes (outer structure, header, payload plaintext, signature input) uses
RFC 8949 section 4.2.1 core deterministic encoding, restricted to this data model:

| CBOR                  | Allowed                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| major 0/1 (integers)  | values in [-(2^53 - 1), 2^53 - 1]                                                              |
| major 2 (byte string) | yes                                                                                            |
| major 3 (text string) | valid UTF-8 only                                                                               |
| major 4 (array)       | yes                                                                                            |
| major 5 (map)         | text string keys only; no duplicate keys; key `__proto__` rejected                             |
| major 6 (tags)        | no                                                                                             |
| major 7               | `false` (f4), `true` (f5), `null` (f6) only; no floats, no `undefined`, no other simple values |

Encoding rules (RFC 8949 4.2.1):

- Integers, lengths and counts use the shortest form.
- Definite lengths only (no indefinite-length items).
- Map keys sorted by the bytewise lexicographic order of their deterministic encodings.
  For text keys this means shorter keys first, then bytewise.
- Maximum nesting depth: at most 32 nested arrays/maps, counting the top-level item (32
  nested arrays are accepted, 33 are rejected).
- Maximum number of data items in one decoded value: `64 + floor(n / 8)` for an input of
  `n` bytes, and never more than 4096 (`MAX_CBOR_ITEMS`; callers may pass a lower
  `maxItems`). Every item counts, including containers, map keys and map values. The v1
  headers and payloads have at most about 120 items.

Decoder rules (strict, fail closed). Before materializing anything, the decoder walks the
CBOR heads without allocating per item and rejects (`malformed`) truncated input,
trailing bytes, string lengths or element counts larger than the remaining input,
indefinite lengths, tags, reserved additional information, nesting deeper than the limit
and item counts above the limit. This bounds time and memory by the input size whatever
the input claims. Then the input must be exactly one data item, with no
trailing bytes, in the data model above, and byte-identical to the deterministic encoding
of the decoded value. Implementations may check this by re-encoding the decoded value and
comparing bytes (ours does). Anything else is rejected, including non-shortest integers
or lengths, indefinite lengths, unsorted or duplicate map keys, floats (also integral
values like `f93c00`), tags, `undefined`, simple values, integers outside the safe range,
non-text map keys and invalid UTF-8.

Library: [`cborg`](https://github.com/rvagg/cborg) 7.x, encoding with
`rfc8949EncodeOptions` (bytewise key sort) after our own validation of the value, and
decoding with `strict`, `allowIndefinite: false`, `allowUndefined: false`,
`allowNaN: false`, `allowInfinity: false`, `allowBigInt: false`,
`rejectDuplicateMapKeys`, `rejectInvalidUtf8`, `useMaps` and no tag decoders. cborg's
`strict` does not enforce key order or float width, hence the re-encoding check.
API: `encodeCanonical(value)`, `decodeCanonical(bytes, { maxItems? })`, both throwing `CborError` with
`reason` `unsupported_value` (encode), `malformed` or `non_canonical` (decode).

## 3. Envelope v1 layout

```
envelope = [ v, header, enc, ct, sig ]      ; CBOR array of 5 items
```

| #   | Name     | CBOR type   | Size (bytes)     | Content                                          |
| --- | -------- | ----------- | ---------------- | ------------------------------------------------ |
| 0   | `v`      | uint        | -                | envelope version, `1`                            |
| 1   | `header` | byte string | 1..512           | deterministic CBOR of the header map (section 4) |
| 2   | `enc`    | byte string | 32               | HPKE encapsulated key                            |
| 3   | `ct`     | byte string | 16..1048576 + 16 | HPKE ciphertext of the payload, including tag    |
| 4   | `sig`    | byte string | 64               | Ed25519 signature (section 7)                    |

Why an array: the version must be readable before anything else is interpreted, and a
fixed position (item 0) gives that for every future version without a key lookup; the
outer structure never needs optional fields (extensibility lives in the header), so
names would only add bytes. Why the header is a byte string and not a nested map: the
exact header bytes are the HPKE AAD and part of the signature input, so receivers use
them as received and never re-encode to verify; the server can still decode them without
keys.

Receivers do not run a generic CBOR decoder on the envelope. The shape is fixed, so they
parse it by hand: the array head (shortest form, count >= 1), item 0 as a shortest-form
uint, then dispatch by version. For v1: count = 5, then four shortest-form byte string
heads whose lengths are checked against the bounds above before anything is copied, and
the input must end exactly after `sig`. Only the header (at most 512 bytes) goes through
the deterministic CBOR decoder (section 2). A non-shortest head, another item type, an
indefinite length or trailing bytes is `malformed`.

Example (`test-vectors/envelopes.json`, case `message`, 355 bytes): `85` (array of 5),
`01`, `589d` + 157 header bytes, `5820` + enc, `58..` + ct, `5840` + sig.

## 4. Header

A CBOR map with text keys. Encoded order (deterministic): `v`, `to`, `from`, `kind`,
`itemId`, `taskId`, `createdMs`, `deadlines`, `deliveryClass`.

| Key             | Type | Required  | Content                                                                                                    |
| --------------- | ---- | --------- | ---------------------------------------------------------------------------------------------------------- |
| `v`             | uint | yes       | protocol version; must equal the envelope `v` (1)                                                          |
| `from`          | text | yes       | sender device ID (`crypto.md` section 2, 22 chars)                                                         |
| `to`            | text | yes       | recipient device ID                                                                                        |
| `itemId`        | text | yes       | item ID, canonical lowercase UUIDv7, chosen by the sender                                                  |
| `createdMs`     | uint | yes       | sender's creation time, Unix ms, 0..2^48-1                                                                 |
| `kind`          | text | yes       | server kind: `message` (also `group_invite`, `group_join`), `task_event`, `result` or `signal`             |
| `deliveryClass` | text | yes       | `durable` or `live_only` (all kinds)                                                                       |
| `taskId`        | text | see rules | task ID (UUIDv7) of task items                                                                             |
| `deadlines`     | map  | see rules | `{ claimMs?, approvalMs?, overallMs? }`, uints 1..604800000 (7 days), `TaskDeadlines` schema; may be empty |

Server kind from payload kind: `task_result` -> `result`; every other `task_*` kind ->
`task_event` (including `task_declined`); `message` -> `message`; `receipt` and
`signal` -> `signal` (`signals.md`). `file_transfer` is reserved and not part of the v1
`ItemPayload`.

Structural rules (checked without keys, so the server can enforce them):

- No other keys.
- `kind = message` or `signal`: no `taskId`, no `deadlines`.
- `kind = task_event` or `result`: `taskId` required.
- `deadlines` only with `kind = task_event` (it is copied from a `task_request`).

`deadlines` is mandatory in the header of every `task_request` (the empty map `{}`
when the payload sets no deadlines) and forbidden for every other payload kind. The
server cannot see the payload kind, so it uses the presence of `deadlines` on a
`task_event` as the signal "this item is a submission" (`tasks.md`, "Task items in
the send path"). `sealEnvelope` always writes it for a `task_request`; the recipient
enforces both directions after decryption (below).

Consistency rules (checked by the recipient after decryption, section 8):

- `kind` matches the payload kind as above.
- `taskId` equals `payload.taskId` for `task_*` payloads (every one must have one) and
  is absent for every other kind. A `signal` payload may carry a `taskId` reference;
  it never goes into the header (`signals.md` section 4).
- For `task_request`: `taskRequestMatchesHeader(payload, header)` (`payloads.ts`):
  the header carries `deadlines`, `deliveryClass` equals `payload.deliveryClass`, and
  each of `claimMs`, `approvalMs`, `overallMs` is equal (an absent payload `deadlines`
  equals the empty header map). A header without `deadlines` is `header_mismatch`. The
  sender copies these fields with `taskRequestHeaderFields(payload)`, which always
  returns `deadlines`.
- For other kinds: no `deadlines` (`header_mismatch`).

Example header (`message` vector), 157 bytes:

```
{"v":1,"to":"hrdd6uRna6naSlfgJI2wqw","from":"eB7-YmN_euabZBct6uqeuA","kind":"message",
 "itemId":"01900000-0001-7000-8000-000000000001","createdMs":1750000000000,
 "deliveryClass":"durable"}
a7 6176 01 62746f 76 687264...  (see headerHex in the vectors)
```

## 5. Payload

The plaintext is the deterministic CBOR encoding of the `ItemPayload` (Zod schema in
`packages/protocol/src/payloads.ts`, JSON Schema in `schemas/item-payload.json`), with
absent optional fields omitted (never encoded as `null` or `undefined`). The sender
validates the payload against the schema before encoding. Maximum plaintext size:
`MAX_INLINE_PAYLOAD_BYTES` = 1048576 bytes (`payloads.ts`); larger payloads are rejected by the sender
(`too_large`).

## 6. Encryption

```
(enc, ct) = SealAuth(pkR = recipient X25519 key, info = "collab-mcp/v1/hpke-auth/message",
                     aad = header bytes, pt = payload bytes, skS = sender X25519 key)
```

HPKE suite and mode as in `crypto.md` section 4. The AAD is the exact `header` byte
string of the envelope.

## 7. Signature

```
signature input = deterministic CBOR of [ "collab-mcp/v1/envelope-signature", header, enc, ct ]
sig             = Ed25519-Sign(sender signing key, signature input)
```

- The first item is the 32-byte ASCII domain label, so an envelope signature can never be
  confused with any other signature made by a device key (section 7.1).
- The CBOR array gives unambiguous length framing of the three byte strings.
- `header` contains the version and both device IDs, so the signature covers them.
- Verification is strict Ed25519 (`crypto.md` section 3).

### 7.1 Device key signing domains (normative)

Every Ed25519 signature made with a device's signing key is over the deterministic CBOR
encoding (section 2) of an array whose first item is a registered ASCII domain label from
this table. Rules:

- A device key never signs bytes that do not follow this form. In particular it never
  signs raw or variable-length bytes chosen by another party (server, contact) without a
  domain label in front.
- Bytes supplied by another party (for example a server nonce) only ever appear as a
  later item of such an array, never as the first item and never as the whole input.
- Each label is used for exactly one structure. A new signed structure, or an
  incompatible change to one, registers a new label (for example with `v2`).
- Verifiers build the signature input themselves, starting with the expected label; they
  never verify a signature over an input taken as is from another party.

| Label (ASCII)                       | Signed array                                                                                             | Specified in               |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------- |
| `collab-mcp/v1/envelope-signature`  | `[label, header, enc, ct]` (section 7)                                                                   | this document              |
| `collab-mcp/v1/connect-challenge`   | `[label, serverId, nonce, deviceId, instanceId]`                                                         | `transport.md` section 3   |
| `collab-mcp/v1/device-registration` | `[label, serverId, accountId, deviceId, encryptionPublicKey, displayName, supportedVersions, timestamp]` | `transport.md` section 6.1 |
| `collab-mcp/v1/device-request`      | `[label, serverId, METHOD, path, timestamp, deviceId]`                                                   | `transport.md` section 6.2 |
| `collab-mcp/v1/mls-binding`         | `[label, deviceId, signingPublicKey, encryptionPublicKey, mlsSignaturePublicKey, createdMs]`             | `groups.md`                |

The labels are distinct CBOR text strings, so no two structures can share a signature
input. `collab-mcp/v1/device-id` (`crypto.md` section 2) is a hash prefix, not a signing
domain, and is never signed.

## 8. Verification order (recipient: `openEnvelope`)

Caller arguments (own keys and device ID, both pinned sender keys from the contact record:
32-byte `Uint8Array`s, and the `maxSkewMs`, `maxAgeMs` and `now` options: non-negative safe
integers when present) are checked first, before the envelope is looked at; any problem is
`invalid_argument`. Then, in order, stopping at the first
failure:

| #   | Check                                                                                                                                                                        | Reason                | ErrorCode             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------- |
| 1   | total size <= `MAX_ENVELOPE_BYTES` (before any decoding)                                                                                                                     | `too_large`           | `payload_too_large`   |
| 2   | shortest-form array head with count >= 1, item 0 is a shortest-form uint (section 3, parsed by hand)                                                                         | `malformed`           | `invalid`             |
| 3   | version decodable (dispatch by item 0, section 11)                                                                                                                           | `unsupported_version` | `unsupported_version` |
| 4   | v1 structure: 5 items, byte strings, sizes (section 3; ct too large: `too_large`), no trailing bytes, header deterministic CBOR, schema and rules, header `v` = envelope `v` | `malformed`           | `invalid`             |
| 5   | header `to` = own device ID                                                                                                                                                  | `wrong_recipient`     | `forbidden`           |
| 6   | header `from` = device ID of the expected sender's signing key                                                                                                               | `wrong_sender`        | `unauthorized`        |
| 7   | Ed25519 signature over the signature input                                                                                                                                   | `bad_signature`       | `unauthorized`        |
| 8   | optional: `createdMs` <= now + `maxSkewMs`; `createdMs` >= now - `maxAgeMs`                                                                                                  | `clock_skew`          | `expired`             |
| 9   | HPKE OpenAuth with the expected sender's X25519 key, header bytes as AAD                                                                                                     | `decrypt_failed`      | `unauthorized`        |
| 10  | plaintext is deterministic CBOR, valid `ItemPayload`, supported kind                                                                                                         | `invalid_payload`     | `invalid`             |
| 11  | header/payload consistency (section 4)                                                                                                                                       | `header_mismatch`     | `invalid`             |
| 12  | optional replay guard, check only: (from, itemId) not remembered (section 9)                                                                                                 | `replay`              | `conflict`            |

All failures throw `EnvelopeError` with `reason` and the protocol `code` shown. The sender
(`sealEnvelope`) reports `invalid_argument`, `invalid_payload` or `too_large`.

The server uses `parseEnvelopeHeader` (steps 1-4, no keys) for routing and may use
`verifyEnvelopeSignature` (steps 1-4, 6, 7) with the sender's signing key from its
device directory to drop forgeries early. The server cannot perform steps 9-11.

Server acceptance rules (normative). A signature proves who wrote a header, not who is
submitting it now: any holder of the bytes, for example the recipient, could resubmit
it. Therefore, for every submitted envelope the server:

- MUST reject it unless `header.from` equals the device ID authenticated on the
  submitting connection (the device-key connect challenge). Nothing is stored, routed or
  accounted to the header's sender (retention, deadlines, quotas, per-sender metadata)
  before this check. Limits keyed by the authenticated connection or account (frame
  budget, send rate limit) may be applied earlier.
- MUST check that `header.to` is a known device that the sender may address.
- MUST deduplicate and key stored items by (`from`, `itemId`), never by `itemId` alone,
  because item IDs are chosen by senders.
- MAY additionally verify the signature (defense in depth).

Rationale for the order: caller arguments first so configuration errors are reported as
such and never fail open; cheap structural checks next; recipient before signature so
misrouted items are reported as such; the signature before decryption so unauthenticated
input never reaches HPKE or the payload decoder; the replay guard last, and as a check
only, so that neither invalid items nor items the caller fails to store consume an item
ID.

## 9. Timestamps and replay

- `createdMs` is set by the sender and authenticated, but sender clocks are not trusted.
  Skew checks are advisory and off by default: stored (durable) items may legitimately be
  days old (requests ~7 days, results ~30 days retention). Use `maxSkewMs` to reject items
  from the future, and `maxAgeMs` either where an old item is meaningless (for example
  live-only interaction) or, far above any queue retention, to bound replays of deleted
  items (below; the reference client uses 150 days).
- Replay: the server could re-deliver a stored envelope. Durable deduplication is done
  by the client store, which records each accepted item under the unique key
  (sender device ID, item ID) and ignores repeats. A client that deletes stored items
  must keep a tombstone of the key for at least the server's maximum queue retention and
  treat a tombstone hit as a repeat (ack, nothing stored), and reject envelopes older than
  its tombstone retention (`maxAgeMs`), so a deleted item cannot return once its tombstone
  expires. `ReplayGuard` is a fast, optional
  first line with two steps: `seen(senderDeviceId, itemId) -> boolean` only checks, and
  `openEnvelope` only calls `seen`; the caller calls `remember(senderDeviceId, itemId)`
  after it has committed the item to its store. An item whose storage or processing
  failed is therefore not rejected when the server redelivers it. `MemoryReplayGuard`
  keeps the last 100000 remembered entries in memory and forgets the oldest beyond that.
- `replay` means "remembered in this process", not "stored". A receiver must never treat
  `replay` as "already stored, ack it" unless its store confirms that it holds
  (sender device ID, item ID); otherwise an item could be acked without ever having been
  stored, and be lost.
- Replay keys include the sender because item IDs are chosen by senders: a malicious
  contact could reuse another sender's item ID, but cannot suppress that sender's item.
- A replayed envelope can only ever be opened by its original recipient (steps 5-9), so
  replay cannot inject new content; it can only repeat an item, which dedup absorbs.

## 10. Size limits

| Constant                   | Value   | Meaning                                              |
| -------------------------- | ------- | ---------------------------------------------------- |
| `MAX_INLINE_PAYLOAD_BYTES` | 1048576 | payload plaintext (deterministic CBOR)               |
| `MAX_HEADER_BYTES`         | 512     | header bytes                                         |
| `ENVELOPE_OVERHEAD_BYTES`  | 1024    | bound for everything except the plaintext            |
| `MAX_ENVELOPE_BYTES`       | 1049600 | `MAX_INLINE_PAYLOAD_BYTES + ENVELOPE_OVERHEAD_BYTES` |

Actual v1 overhead is at most 1 (array) + 1 (v) + 3 + 512 (header) + 2 + 32 (enc) + 5 +
16 (ct framing and tag) + 2 + 64 (sig) = 638 bytes, so every valid v1 envelope fits.
Receivers reject anything larger than `MAX_ENVELOPE_BYTES` before decoding.

## 11. Versioning

- Every envelope version is a CBOR array whose item 0 is the version (uint). Decoders
  read item 0 and dispatch to the decoder for that version; unknown versions fail with
  `unsupported_version`.
- Which versions can be decoded is independent of which versions are sent and advertised
  (`SUPPORTED_PROTOCOL_VERSIONS`, `versioning.md`). The implementation keeps one decoder
  per version (`DECODABLE_ENVELOPE_VERSIONS`); a version that is no longer sent stays
  decodable for the retention period.
- The header repeats the version (`v`), which is therefore authenticated (AAD and
  signature); it must equal the outer version.
- A new envelope version adds a decoder and its own signature domain label and HPKE
  `info` (for example `collab-mcp/v2/...`). Old decoders stay at least as long as stored
  items of that version can exist (the retention period, see `versioning.md`), so
  stored items remain readable by newer clients.
- New optional header fields require a new version in v1's strict schema (unknown keys
  are rejected, so old and new readers never silently disagree about what was signed).

## 12. Test vectors

`test-vectors/envelopes.json`, generated by `packages/protocol/src/envelope-vectors.ts`
(`bun packages/protocol/scripts/generate-envelope-vectors.ts`):

- `devices`: alice, bob (same secrets as `crypto.json`) and carol, with secrets, public
  keys and device IDs.
- `cbor.valid`: values (JSON; byte strings as `{"$hex": ...}`) with their exact
  deterministic encodings, including 32 nested arrays and the largest array of zeros within
  the item limit. `cbor.invalid`: inputs every decoder must reject, including 33 nested
  arrays, an array one item above the limit, length and count claims beyond the input,
  UTF-8 encoded surrogates, overlong UTF-8, `-(2^53)`, NaN and `-0.0`.
- `envelopes`: per case the inputs (including `ikmE`), `header` (JSON), `headerHex`,
  `plaintextHex`, `enc`, `ciphertext`, `signatureInputHex`, `signature`, `envelopeHex` and
  the expected outcome of opening as bob from alice (`ok` or a reason). Four cases are
  correctly signed and encrypted by alice but inconsistent (`header_mismatch`): wrong
  kind, wrong task ID, a `task_request` header without `deadlines`, and `deadlines` on
  a `task_cancel`. `task_request_without_deadlines` shows the mandatory empty map.
- `tampered`: modifications of the `message` envelope with the expected reason.

Every field is a deterministic function of the inputs: the HPKE ephemeral key of each
case is `DeriveKeyPair(ikmE)` (RFC 9180 section 7.1.3), as in the RFC 9180 vectors, and
Ed25519 is deterministic. A reimplementation must reproduce every field byte-exactly,
including `enc` and `ciphertext` (which checks its HPKE `info`, AAD placement and key
schedule end to end), and open every envelope. The generator uses the test-only
`@collabmcp/crypto/testing` subpath (`unsafeSealWithIkmE`) for this; a fixed ephemeral
key must never be used outside test vectors. The test rebuilds the file and compares it
byte for byte. Device handles for fixed secrets are built through the public API by
wrapping the secrets in the documented storage format (`crypto.md` section 5) and
calling `unwrapDeviceKeys`.
