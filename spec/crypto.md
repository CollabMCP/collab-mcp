# Cryptography: keys, signatures, HPKE, wrapped key storage

Status: draft, protocol version 1. Implementation: `packages/crypto` (Rust in
`packages/crypto/crate`, compiled to WebAssembly, with a TypeScript wrapper). This
document is normative for any implementation; an implementation must reproduce
`spec/test-vectors/crypto.json` exactly. An independent TypeScript implementation on
`@noble/*` is kept as a test-only reference in `packages/crypto-conformance`; the two are
tested against each other.

All strings below are ASCII. `||` is byte concatenation. Hex is lowercase.

## 1. Device keys

Each device has one identity consisting of two independent key pairs:

| Key        | Algorithm                            | Secret         | Public   |
| ---------- | ------------------------------------ | -------------- | -------- |
| Signing    | Ed25519 (RFC 8032, pure, no context) | 32-byte seed   | 32 bytes |
| Encryption | X25519 (RFC 7748)                    | 32-byte scalar | 32 bytes |

- Both secrets are 32 bytes from the platform CSPRNG, generated independently.
- The X25519 secret is stored as generated (unclamped); clamping happens inside X25519
  as specified by RFC 7748. It is used directly as the HPKE `skX` (RFC 9180 7.1.2
  `SerializePrivateKey`/`DeserializePrivateKey` for X25519 are the identity).
- Private keys are opaque handles (`DeviceKeys`): a JavaScript object whose only state
  is held in ECMAScript private fields, and whose secret bytes exist only in the linear
  memory of the WebAssembly module. No property, getter, method, `toJSON`, `toString` or
  inspect output exposes secret bytes (`toJSON` returns `{ "type": "DeviceKeys",
  "deviceId": ... }`). Handles cannot be constructed by callers. Secret bytes leave the
  module only via `wrapDeviceKeys` (section 5).
- `disposeDeviceKeys(keys)` zeroizes the private keys of a handle and frees them at once.
  Afterwards `sign`, `seal`, `open` and `wrapDeviceKeys` with that handle fail with
  `invalid_input`; `devicePublicKeys` and the string forms keep working. Disposing twice
  is harmless. A handle that is never disposed is zeroized when it is garbage collected
  (on engines with `FinalizationRegistry`).
  Callers dispose a handle when they stop using it (for example when a session closes).
- Scope of the handle: it prevents accidental exposure (logging, serialization,
  `structuredClone`, misuse of the API). It is not an isolation boundary against hostile
  code running in the same JavaScript realm: such code can reach the memory of the
  WebAssembly module or replace globals the module calls at runtime
  (`crypto.getRandomValues`, `WebAssembly.Instance`). In-process code can also read the
  wrapping key from the keychain, so this matches the remaining limitations (section 9).

## 2. Device ID

```
deviceId = base64url_nopad( SHA-256( "collab-mcp/v1/device-id" || signingPublicKey )[0..16] )
```

- Prefix: the 23 ASCII bytes `collab-mcp/v1/device-id`
  (hex `636f6c6c61622d6d63702f76312f6465766963652d6964`), no terminator. No
  terminator is needed because the public key has a fixed length of 32 bytes.
- Truncated to the first 16 bytes (128 bits) of the digest.
- base64url per RFC 4648 section 5, without padding: always 22 characters
  matching `^[A-Za-z0-9_-]{21}[AQgw]$` (the last character carries only 2 bits).
- Input must be exactly 32 bytes; it is not checked to be a valid curve point.

What a device ID may be trusted for:

- A device ID is a lookup label, never an authenticator. 128 bits give only 64-bit
  collision resistance: an attacker can grind two signing keys with the same device ID
  (about 2^64 work). Taking over the ID of an existing device needs a second preimage
  (2^128). The ID covers only the signing key, not the X25519 key.
- Clients pin and compare the FULL public keys (Ed25519 signing key and X25519
  encryption key) of a peer device, never only its device ID.
- The server MUST reject registering a device ID that already exists with other keys
  or under another account; a device ID maps to exactly one key set for its lifetime.
  Registering the same keys again for the same account is an idempotent retry
  (`transport.md` section 6.1).

## 3. Signatures

- Ed25519 per RFC 8032 (PureEdDSA, empty context).
- `verify` returns `false` for any invalid or malformed signature or key and never
  throws on wrong lengths.

### 3.1 Verification rules

Verification is strict (RFC 8032 / FIPS 186-5 decoding, not ZIP-215) and is defined by
the following algorithm. A reimplementation MUST accept exactly the same set of
(public key, message, signature) triples; the edge cases in
`test-vectors/ed25519-edge-cases.json` pin it. Input: public key `A_bytes` (32 bytes),
message `M`, signature `R_bytes || S_bytes` (32 + 32 bytes).

1. Lengths: public key not 32 bytes or signature not 64 bytes: reject.
2. Decode `A` from `A_bytes` and `R` from `R_bytes` with RFC 8032 5.1.3, rejecting
   non-canonical encodings: let `y` be the 255 low bits (little-endian) and `x_0` the
   top bit. Reject if `y >= p` (p = 2^255 - 19), if `x^2 = (y^2 - 1) / (d y^2 + 1)` has
   no square root, or if `x = 0` and `x_0 = 1`. Any failure: reject.
3. `S` = little-endian integer of `S_bytes`. Reject if `S >= L`
   (L = 2^252 + 27742317777372353535851937790883648493). `S = 0` is allowed.
4. Reject if `A` has small order, i.e. `[8]A` is the identity (the 8 points of the
   torsion subgroup). This is stricter than RFC 8032, which has no such check.
5. `R` is NOT checked for small order: a small-order or mixed-order `R` is accepted if
   the equation in step 7 holds.
6. `k` = SHA-512(`R_bytes` || `A_bytes` || `M`) as a little-endian integer, mod L. The
   hash uses the bytes exactly as received.
7. Accept if and only if the cofactored equation holds: `[8]([S]B - R - [k]A)` is the
   identity. The cofactorless equation `[S]B = R + [k]A` is not used; it rejects some
   signatures with torsion components in `R` or `A` that this rule accepts (edge cases
   4 and 5).

This is implemented directly on `curve25519-dalek` types (`packages/crypto/crate/src/sign.rs`).
It is also the behavior of `@noble/curves` 2.x `ed25519.verify` with `{ zip215: false }`,
which the test-only reference uses.
It differs from ed25519-dalek `verify_strict` (which also rejects small-order `R` and
uses the cofactorless equation) and from ZIP-215 (which accepts `y >= p`, `x = 0` with
`x_0 = 1`, and small-order `A`). For honestly generated signatures all of them agree;
for crafted ones they do not, so an implementation must implement steps 1-7 exactly
rather than use `verify_strict` as is.

### 3.2 Domain separation

- This layer adds no domain separation to the signed message. Every signature made with
  a device key must be over a deterministic CBOR array whose first item is a registered
  domain label; the rules and the label registry are in `envelopes.md` section 7.1
  (envelope signature, connect challenge, device registration, device request; the
  last three are specified in `transport.md`).

## 4. Message encryption: HPKE

RFC 9180, mode_auth (0x02), single-shot (`SealAuth` / `OpenAuth`, sequence number 0).

| Parameter | Value                      | ID     |
| --------- | -------------------------- | ------ |
| KEM       | DHKEM(X25519, HKDF-SHA256) | 0x0020 |
| KDF       | HKDF-SHA256                | 0x0001 |
| AEAD      | ChaCha20Poly1305           | 0x0003 |

- `skS` / `pkS`: the sender device's X25519 key pair (sender authentication).
- `pkR`: the recipient device's X25519 public key.
- `info` = `collab-mcp/v1/hpke-auth/message`
  (hex `636f6c6c61622d6d63702f76312f68706b652d617574682f6d657373616765`). It contains the
  protocol label and version; a future incompatible change uses a new `info`.
- `aad`: supplied by the caller (the envelope layer binds its header here).
- Output: `enc` (32 bytes, the ephemeral X25519 public key) and `ciphertext`
  (plaintext length + 16-byte Poly1305 tag). A fresh ephemeral key is generated per seal.
- `open` fails (`CryptoError` code `open_failed`) on a wrong sender key, wrong recipient,
  modified `enc`/ciphertext/tag, wrong `aad`, or malformed lengths.
- Low-order points fail closed: every DH (`DH(skE, pkR)`, `DH(skS, pkR)` on seal,
  `DH(skR, enc)`, `DH(skR, pkS)` on open) rejects a low-order public value (u = 0, 1,
  p - 1, the two order-8 points, and their non-canonical encodings) and an all-zero DH
  output, as RFC 9180 7.1.4 requires. On seal this gives `seal_failed`, on open
  `open_failed`.
- Auth mode authenticates the sender's static key to the recipient, but is not
  non-repudiable and, like all HPKE modes, provides no forward secrecy against
  compromise of the recipient's static key; it is also subject to key-compromise
  impersonation (RFC 9180 9.1.1). Signatures (section 3) are used where third-party
  verifiable authenticity is needed.

### 4.1 HPKE implementation

`packages/crypto/crate/src/hpke.rs` is a thin RFC 9180 implementation of exactly this
suite and mode, composed only from audited primitives of the dalek and RustCrypto crates:
`x25519-dalek` (X25519), `hkdf` and `sha2` (HKDF extract/expand, SHA-256) and
`chacha20poly1305`. It implements, following the RFC pseudocode:

- `LabeledExtract` / `LabeledExpand` (RFC 9180 4) with `suite_id` = `"KEM" || 0x0020`
  for the KEM and `"HPKE" || 0x0020 || 0x0001 || 0x0003` for the key schedule.
- `AuthEncap` / `AuthDecap` (4.1): `dh = DH(skE, pkR) || DH(skS, pkR)` (sender) or
  `DH(skR, enc) || DH(skR, pkS)` (recipient), `kem_context = enc || pkR || pkS`,
  `shared_secret = ExtractAndExpand(dh, kem_context)`.
- `KeySchedule` (5.1) for mode_auth with the default (empty) `psk` and `psk_id`, giving
  `key` (32 bytes) and `base_nonce` (12 bytes). The exporter secret is not derived.
- Single-shot `SealAuth` / `OpenAuth` (6.1): one AEAD operation with nonce
  `base_nonce` (sequence number 0).
- `DeriveKeyPair` (7.1.3) only to reproduce test vectors. In production the ephemeral
  secret is 32 bytes from the CSPRNG (7.1.2).

Why not a library: the part of RFC 9180 we need is small, every step of it is pinned by
the RFC A.2.3 vector, and composing it from the primitives keeps every intermediate
secret under our control (zeroization, the constant-time all-zero check of DH outputs).
The low-order check is the all-zero test of the DH output, in constant time; with a
clamped scalar the output is zero exactly for the low-order inputs listed above.

Verification:

- RFC 9180 A.2.3 (exactly this suite and mode): every intermediate value is reproduced
  (derived keys, shared secret, key, base nonce), seal reproduces `enc` and the sequence-0
  ciphertext byte for byte, open recovers the sequence-0 plaintext.
- `crypto.json` `hpkeAuthSeal` is reproduced byte for byte.
- Differential tests against the TypeScript reference (itself composed from `@noble/*`):
  random keys, plaintexts, aad, `ikmE` and `info` give identical `enc` and ciphertext,
  each implementation opens what the other sealed, and mutated inputs are rejected alike.

Why this suite: ChaCha20Poly1305 is chosen over AES-128-GCM so the AEAD is the same
portable code path on every runtime (no dependence on platform AES-GCM or AES-NI) and
matches the ChaCha family used for key wrapping. The suite is widely implemented.

## 5. Wrapped device keys (storage format)

Device private keys are stored only in wrapped form. The wrapping key is a 32-byte
uniformly random key supplied by the caller (from the OS keychain or an owner-only file
shared by all processes of the device); it is not a password.

- The wrapping key MUST be used only for wrapping device keys. Other local secrets (for
  example a login token) use their own keys; if they share a keychain root secret, each
  use derives its own subkey with its own HKDF label.
- The AEAD key is derived from the wrapping key, never used directly:

  ```
  aeadKey = HKDF-SHA256(ikm = wrappingKey, salt = "" (empty), info = "collab-mcp/v1/wrap-key", L = 32)
  ```

  `info` is the 22 ASCII bytes `collab-mcp/v1/wrap-key`
  (hex `636f6c6c61622d6d63702f76312f777261702d6b6579`). HKDF per RFC 5869; an empty
  salt means a salt of 32 zero bytes.

Version 1 layout, total 105 bytes:

| Offset | Length | Field                                                                         |
| ------ | ------ | ----------------------------------------------------------------------------- |
| 0      | 1      | version = `0x01`                                                              |
| 1      | 24     | nonce (random)                                                                |
| 25     | 80     | XChaCha20-Poly1305 ciphertext: 64 bytes encrypted plaintext, then 16-byte tag |

- AEAD: XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha, as implemented by the
  `chacha20poly1305` crate and by `@noble/ciphers`), key = `aeadKey`, nonce = bytes 1..25.
- Plaintext (64 bytes) = Ed25519 seed (32) || X25519 secret (32).
- AAD = `collab-mcp/v1/wrapped-device-keys` (33 ASCII bytes) || version byte `0x01`,
  i.e. hex `636f6c6c61622d6d63702f76312f777261707065642d6465766963652d6b65797301`.
- Public keys are not stored; they are recomputed from the secrets on unwrap.
- A new random nonce is drawn for every wrap (192-bit nonces make random choice safe).

Unwrap rules (fail closed, `CryptoError`), checked in this order; the first that applies
decides the error:

1. Wrapping key not exactly 32 bytes: `invalid_input`. This is checked first, whatever
   the blob is.
2. Empty input: `unwrap_failed`.
3. First byte not `0x01`: `unsupported_version` (future versions get their own layout).
4. Length not exactly 105: `unwrap_failed`.
5. AEAD authentication failure (wrong key, any modified byte): `unwrap_failed`.

`wrapDeviceKeys` likewise rejects a wrapping key that is not exactly 32 bytes with
`invalid_input`.

## 5a. MLS (group chats)

Group chats use MLS (RFC 9420), cipher suite 0x0003
(`MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519`), as `groups.md` specifies. The
protocol logic comes from OpenMLS 0.9.2 (audited); every primitive it uses is this
module's own (`crate/src/mls/provider.rs`): SHA-256, HKDF and HMAC, ChaCha20Poly1305, HPKE
in mode_base (RFC 9180, built on the same steps as the Auth mode of section 4 and pinned by
the A.2.1 vector in `test-vectors/rfc9180-base-x25519-sha256-chacha20poly1305.json`),
Ed25519 signing, and Ed25519 verification with the strict rules of section 3.1.

- MLS signatures use a separate per-device key (the MLS signature key), never the device
  signing key, because MLS signs its own structures (`SignWithLabel`) and device-key
  signatures must follow section 3.2. The device signing key signs only the MLS binding
  (`envelopes.md` 7.1, label `collab-mcp/v1/mls-binding`).
- The MLS identity and the group states leave the module only encrypted
  (XChaCha20-Poly1305) under a 32-byte MLS key the caller derives from its keychain root
  secret with its own label; never under the device-key wrapping key of section 5.

## 6. Errors

`CryptoError` with `code` in: `invalid_input` (wrong type/length of a caller argument,
non-handle passed as keys), `open_failed`, `seal_failed`, `unwrap_failed`,
`unsupported_version`. A disposed handle counts as an invalid argument (`invalid_input`).
Messages never contain key material; underlying library errors are not attached.

## 7. Helpers

- `randomBytes(n)`: platform CSPRNG (`crypto.getRandomValues`, through the `getrandom`
  crate), `0 <= n <= 1048576`.
- `constantTimeEqual(a, b)`: constant time in the content (`subtle`); different lengths
  return `false` immediately (length is not secret).

## 8. Test vectors

- `test-vectors/rfc8032-ed25519.json`: RFC 8032 7.1 TEST 1-3.
- `test-vectors/rfc7748-x25519.json`: RFC 7748 5.2 (first two) and 6.1.
- `test-vectors/rfc9180-auth-x25519-sha256-chacha20poly1305.json`: RFC 9180 A.2.3 (first
  three encryptions, all exports).
- `test-vectors/ed25519-edge-cases.json`: Ed25519 verification edge cases with the
  expected result under section 3.1: the 12 cases of "Taming the many EdDSAs"
  (Chalkias, Garillot, Nikolaenko 2020, ed25519-speccheck) and 3 of ours (small-order
  `R` with an honest key, and `y >= p` encodings of `R` and `A`).
- `test-vectors/crypto.json` (ours): fixed device keys (`alice`, `bob`), device IDs, an
  Ed25519 signature, a wrapped key blob with fixed wrapping key and nonce (including the
  derived `aeadKey`), and an HPKE Auth seal with our `info` and a fixed `ikmE` (the
  ephemeral key is `DeriveKeyPair(ikmE)`, RFC 9180 7.1.3). Generated by
  `packages/crypto/src/test-vectors.ts` with the fixed-randomness helpers of
  `packages/crypto/src/testing/unsafe-deterministic.ts` (exported only under the
  test-only `@collabmcp/crypto/testing` subpath, never from the main entry; they run in
  a separate WebAssembly module built with the cargo feature `unsafe-testing`, so the
  production module has no entry point for raw secrets or chosen randomness); a
  test asserts the file is reproduced exactly.

## 9. Secret handling and remaining limitations

The implementation is Rust compiled to WebAssembly. What that gives, and what remains:

- Constant time: operations on secrets run in WebAssembly, in code written to be
  constant time (scalar multiplication in `curve25519-dalek`, comparisons and the DH
  all-zero check with `subtle`, AEAD tag checks). No JavaScript code and no BigInt
  arithmetic handles secrets. Signature verification uses variable-time arithmetic, on
  public values only. Remaining: WebAssembly engines do not promise constant-time
  execution, so this is constant-time code, not a guarantee about every engine.
- Memory wiping: device keys, CPace scalars and all intermediate secrets (DH outputs,
  HKDF outputs, the HPKE shared secret, key and nonce, the wrap AEAD key and plaintext,
  the CPace generator, K, ISK, MAC key and expected tag) are zeroized when dropped; every
  heap block is zeroized when it is freed; every call that handles a secret overwrites
  the stack it used before returning. A test scans the whole memory of the module for
  known secrets after each kind of operation. `disposeDeviceKeys` wipes a handle at
  once; a CPace session is wiped by its first `receive`/`verify`. Remaining: a handle
  that is not disposed is wiped only when it is garbage collected (never, if the process
  exits first); after a WebAssembly trap (CSPRNG or allocation failure) the cleanup of
  that call does not run; byte arrays that cross the API (the wrapping key and the CPace
  password passed in, a decrypted plaintext passed out) are ordinary JavaScript memory
  owned by the caller.
- No in-process isolation: opaque handles prevent accidental exposure, not extraction by
  hostile code in the same JavaScript realm (section 1).
- These matter mainly against an attacker already on the user's machine, not against the
  relay server or the network that end-to-end encryption targets.
