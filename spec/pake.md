# PAKE for connect codes (CPace)

Status: draft, protocol version 1. Implementation: `packages/crypto/crate/src/pake/`
(Rust, compiled to WebAssembly; wrapper in `packages/crypto/src/pake.ts`).

## Purpose

Two devices connect with a short spoken code such as `bob#25-8741`:

- `bob#25` is the routing part. The server sees it and uses it to find the open
  connect window.
- `8741` is the secret part. It never leaves the two devices in any form and is used
  only as the password of a PAKE run between the devices, relayed by the (untrusted)
  server.

A server (or anyone on the path) that does not know the secret digits cannot make
both devices accept keys of its choosing; it can only make one online guess per
connect window.

## Suite

- Protocol: CPace as specified in `draft-irtf-cfrg-cpace-21` (IRTF CFRG), in the
  initiator-responder setting (`transcript_ir`).
- Cipher suite: `CPACE-RISTR255-SHA512` (group ristretto255 per RFC 9496, hash
  SHA-512, `G.DSI = "CPaceRistretto255"`).
- Libraries: `curve25519-dalek` (ristretto255, RFC 9496 element derivation), `sha2`
  (SHA-512) and `hmac`.
- The draft's ristretto255 test vectors (Appendix A.1, A.3, B.3) pass bit-exactly; they
  are in `spec/test-vectors/cpace-ristretto255-sha512.json`. The draft has no vector
  for key confirmation; local known-answer values for the tags of the B.3 run are in
  the tests (marked as local, not from the draft).

## Roles

- Initiator (A): the device whose user TYPES the code (Alice enters `bob#25-8741`,
  for example with `/collab:connect` in Claude Code or `collab connect <code>`). A
  sends MSGa.
- Responder (B): the device that OWNS the connect window (Bob opened it with
  `/collab:connect` or `collab connect` and read the code out). B replies with MSGb and its confirmation tag Tb in the
  same step.

## Message flow

Exactly three messages, in this order:

```
A (initiator, typed the code)                   B (responder, window owner)
g  = calculate_generator(PRS, CI, sid)          g  = calculate_generator(PRS, CI, sid)
ya = sample_scalar(); Ya = ya * g
MSGa = lv_cat(Ya, ADa)
                     1. MSGa  -------->
                                                abort if Ya invalid, identity or == Yb
                                                yb = sample_scalar(); Yb = yb * g
                                                MSGb = lv_cat(Yb, ADb)
                                                K = yb * decode(Ya)
                                                ISK = SHA-512(lv_cat("CPaceRistretto255_ISK", sid, K) || MSGa || MSGb)
                                                Tb = HMAC-SHA-512(mac_key, MSGb)
                     2. MSGb, Tb  <----
abort if Yb invalid, identity or == Ya
K = ya * decode(Yb)
ISK = SHA-512(lv_cat("CPaceRistretto255_ISK", sid, K) || MSGa || MSGb)
verify Tb; abort if wrong
Ta = HMAC-SHA-512(mac_key, MSGa)
                     3. Ta  ---------->
                                                verify Ta; abort if wrong
```

- A verifies Tb BEFORE it sends Ta. A never releases Ta for a run it has not
  confirmed.
- B verifies Ta last. Only then does B treat A's keys as verified.
- `calculate_generator`: `SHA-512(generator_string(DSI, PRS, CI, sid, 128))`, all 64
  bytes fed to the RFC 9496 element derivation.
- `sample_scalar`: 32 random bytes, bits 252..255 cleared, little-endian; zero is
  resampled.
- Wire messages are exactly `lv_cat(Y, AD)` (LEB128 length + 32-byte point, LEB128
  length + AD). Decoding is strict: minimal LEB128 only, point length exactly 32, no
  trailing bytes, AD of 1 to 4096 bytes (an empty AD is rejected).
- A message whose point is not a canonical ristretto255 encoding, or decodes to the
  identity, aborts the run (`CpaceError` code `INVALID_POINT`).
- A message whose point equals the receiver's own point aborts the run (`REFLECTION`).
  This is a local check, not from the draft; see "Reflection" below.

## Inputs

| Input     | Content                                                                         | Notes                                                       |
| --------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| PRS       | the 4 secret digits as ASCII (`connectSecretToPassword`)                        | never sent to the server                                    |
| sid       | connect window id assigned by the server (one run per window)                   | public; 16 to 1024 bytes; devices never reuse one           |
| CI        | routing part (e.g. `bob#25`) plus the identities of both roles, initiator first | not sent on the wire; both sides must build identical bytes |
| ADa / ADb | each device's id, public keys (Ed25519, X25519) and display name                | sent in clear in the message, bound into ISK; never empty   |

The exact byte composition of sid, CI and AD is defined in `connect.md` section 3
(sid from the window id alone). The server chooses the window id, so the devices
cannot rely on it being fresh: uniqueness of sid is enforced by the devices, which never
start a second run for a window id they have used before (`connect.md` section 3).
Session keys stay unique anyway because Ya and Yb are fresh per run. Requirements on it
from this layer:

- Both devices must build byte-identical sid and CI; any difference just produces a
  failed exchange.
- CI must associate identities with roles (initiator first, responder second), as the
  draft requires when both identities are placed in CI (Section 10.1.1).
- Each device must use only one role per (PRS, sid) (draft Section 10.1.2, loopback
  protection).

## Key confirmation

Explicit key confirmation follows the draft's recommendation (Section 10.4), with
`H = SHA-512` and `MAC = HMAC-SHA-512`:

```
mac_key = SHA-512("CPaceMac" || sid || ISK)
Ta = HMAC-SHA-512(mac_key, MSGa)    sent by the initiator (message 3)
Tb = HMAC-SHA-512(mac_key, MSGb)    sent by the responder (message 2)
```

Each party MACs the message it sent. Tags are compared in constant time. The tag
order is fixed by the message flow above: Tb first, Ta only after Tb verified.

### Reflection

Ta and Tb differ only as long as MSGa and MSGb differ. If an attacker reflects MSGa
back to A as MSGb, the transcript contains the same message twice, so the expected Tb
equals A's own Ta, and a reflected Ta would be accepted as Tb without knowledge of
the code. This is prevented three times over:

1. A receiver aborts (`REFLECTION`) when the received point equals its own point
   (A receiving Ya as Yb; B receiving Yb as Ya). The confirmation layer also refuses
   any transcript with MSGa == MSGb.
2. The message order: A verifies Tb before it sends Ta, so A's tag is never
   available to be reflected while A is still waiting for Tb.
3. The connect flow checks that the peer AD is not the device's own AD (see below).

## API (`@collab-mcp/crypto`)

The API is a pair of role-bound, single-use session objects. The ISK never leaves
the module: the objects choose the correct peer role for verification themselves and
return only the authenticated peer AD.

```ts
connectSecretToPassword(digits: string): Uint8Array

// Initiator (typed the code)
cpaceInitiator(params: CpaceParams): CpaceInitiator
CpaceInitiator.message: Uint8Array                                     // MSGa, send to B
CpaceInitiator.receive(responderMessage: Uint8Array, responderTag: Uint8Array): CpaceInitiatorResult
CpaceInitiator.consumed: boolean

// Responder (window owner)
cpaceResponder(params: CpaceParams, initiatorMessage: Uint8Array): CpaceResponder  // throws CpaceError
CpaceResponder.message: Uint8Array                                     // MSGb, send to A
CpaceResponder.confirmationTag: Uint8Array                             // Tb, send with MSGb
CpaceResponder.verify(initiatorTag: Uint8Array): CpaceResponderResult
CpaceResponder.consumed: boolean

type CpaceInitiatorResult =
  | { ok: true; confirmationTag: Uint8Array; peerAd: Uint8Array }     // send confirmationTag (Ta) to B
  | { ok: false; error: CpaceError }
type CpaceResponderResult = { ok: true; peerAd: Uint8Array } | { ok: false }

interface CpaceParams { password; sid; ci; ad }   // ad = this party's own AD
```

- `CpaceInitiator.receive` works once. The first call removes the secret scalar from
  the object, whether it succeeds or fails; later calls return `STATE_CONSUMED`. It
  never throws on bad peer input: any failure is `{ ok: false, error }`.
- `CpaceResponder.verify` works once; later calls return `{ ok: false }`. The
  responder object holds no key material: the ISK is erased once MSGb, Tb and the
  expected Ta are computed.
- `cpaceResponder` throws `CpaceError` for malformed params or an invalid MSGa (abort).
- Errors are `CpaceError` with `code` in `INVALID_PARAMS`, `INVALID_MESSAGE`,
  `INVALID_POINT`, `REFLECTION`, `CONFIRMATION_FAILED`, `STATE_CONSUMED`, `INTERNAL`.
- Both objects keep their state in ECMAScript private fields and print/serialize as
  `[CpaceInitiator]` / `[CpaceResponder]`. They cannot be constructed directly.
- When an object is used up, its secret scalar (initiator) or expected tag (responder)
  is zeroized (`crypto.md` section 9).

## Requirements on the connect flow

- One run per connect window. The server relays exactly one run per window: one
  MSGa, one (MSGb, Tb) and one Ta. A frame out of order or in the wrong role from a
  participant fails the run (`connect.md` section 4, `protocol_error`); frames from
  anyone else are refused without touching the window.
- Each device creates at most one session object per window (one `cpaceInitiator`
  on A, one `cpaceResponder` on B). A new run needs a new code with fresh digits.
- Any incomplete or failed run consumes the code. Once a device has sent or received
  a CPace message for a window, a run that does not end in successful confirmation
  (abort, bad or missing tag, timeout, disconnect) closes the window for both sides,
  and each device shows the warning "connection failed, possible interception,
  generate a new code" (the few exceptions where no attack is possible are listed in
  `connect.md` section 4). There is no retry with the same code, also not after a
  "network error". So an attacker gets at most one guess per code, and an abandoned
  run is not a silent extra check.
- Peer AD: after success, parse `peerAd` with a strict, versioned schema (exact key
  lengths, no trailing data) and abort the window on any parse failure. Check that
  the peer AD is not the device's own AD (a second guard against reflection). Then
  show the peer's identity (`connect.md` section 5: PAKE-verified device keys and
  name, server-attested handle) and pin the keys after `cw_done`.

## Security argument

- CPace is a balanced PAKE with a security proof in the UC model (draft Section 10,
  [AHH21]). An attacker who does not know PRS learns nothing about it from passively
  observed runs, and offline dictionary attacks on the transcript are infeasible: the
  generator depends on PRS, and the transcript reveals only `y * g` for random y.
- An active attacker (including the relay server) can test exactly one password guess
  per run it actively participates in. Posing as A with a guessed code, it receives Tb
  and can check its guess offline; posing as B, it learns whether A accepts its Tb.
  Either way it is one guess, and with 4 decimal digits the success probability is
  1/10000.
- One run per window, and every incomplete or failed run consumes the code (see the
  connect-flow requirements). Hence the attacker's success probability per code is
  1/10000. A failed attempt is visible to the attacked device, and the window is
  closed for both: the other side sees its window end and must generate a new code.
- Reflection of a device's own message or tag does not count as a guess and never
  succeeds (see "Reflection").
- Binding: sid ties the run to the server-assigned window (fresh scalars make each
  run's keys unique; devices refuse a reused window id); CI binds
  the routing part and both roles; ADa/ADb bind each device's public keys. Changing
  any of them yields different ISKs and fails confirmation, so a successful run
  authenticates the exchanged device keys under the shared code.
- With explicit key confirmation, CPace provides perfect forward security (draft
  Section 10.4): later compromise of the code does not reveal past ISKs.
- K and the ISK are never exposed outside the module (draft Section 10.3). If the
  connect flow ever needs a session key, it will be derived inside the module with
  HKDF and a distinct label, after confirmation.
