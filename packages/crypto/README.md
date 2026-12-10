# @collabmcp/crypto

The collab-mcp encryption core (`spec/crypto.md`, `spec/pake.md`): device keys, Ed25519
signatures, HPKE Auth mode, wrapped key storage and the CPace PAKE. It is implemented in
Rust, compiled to WebAssembly and wrapped in TypeScript. No I/O. Private keys are opaque
handles and leave the module only wrapped (encrypted).

Using the package needs no Rust toolchain: the compiled WebAssembly modules are committed
(`src/generated`). The toolchain is only needed to change the Rust code and rebuild them
(see "Build").

## Layout

| Path                             | Content                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| `crate/`                         | Cargo crate `collab-mcp-crypto`: the library and, for `wasm32`, the wasm-bindgen bindings    |
| `crate/src/testing.rs`           | TEST ONLY fixed-randomness helpers, behind the cargo feature `unsafe-testing`                |
| `src/`                           | TypeScript wrapper: argument type checks, opaque handle classes, error translation           |
| `src/testing/`                   | TEST ONLY subpath `@collabmcp/crypto/testing` (uses the `unsafe-testing` build)              |
| `src/generated/prod`, `/testing` | Build output: wasm-bindgen glue and the WebAssembly module as base64. Committed, do not edit |
| `scripts/build-wasm.ts`          | Rebuilds `src/generated` (or checks that it is up to date)                                   |
| `scripts/node-smoke.mjs`         | Loads the package under plain Node and runs every operation                                  |

The package depends on no other package of the monorepo.

## What is implemented where

Everything that touches key material is Rust. The primitives come only from the dalek
and RustCrypto crates; nothing is hand-rolled. One exception, for group chats: the MLS
protocol logic (RFC 9420) comes from OpenMLS 0.9.2, pinned exactly, which had an
independent security audit (SRLabs). OpenMLS runs on this crate's own provider
(`crate/src/mls/provider.rs`), so every primitive it uses is still one of the table below
(strict Ed25519 verification included); what it adds is protocol code and its
serialization crates (`tls_codec`, `serde`, `thiserror`, `log`, `rayon`, `zeroize`, and
`web-time` in WebAssembly). The MLS API is the `@collabmcp/crypto/mls` subpath
(`spec/groups.md`).

| Function                           | Crates                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------ |
| Ed25519 signing                    | `ed25519-dalek`                                                          |
| Ed25519 verification (spec 3.1)    | `curve25519-dalek` (point decoding, scalars, double scalar mult), `sha2` |
| X25519                             | `x25519-dalek`                                                           |
| HPKE Auth mode (RFC 9180)          | `x25519-dalek`, `hkdf`, `sha2`, `chacha20poly1305`                       |
| Wrapped device keys                | `hkdf`, `sha2`, `chacha20poly1305` (XChaCha20-Poly1305)                  |
| CPace                              | `curve25519-dalek` (ristretto255), `sha2`, `hmac`                        |
| Zeroization, constant time, CSPRNG | `zeroize`, `subtle`, `getrandom`                                         |

HPKE is composed from the primitives exactly as `spec/crypto.md` section 4.1 describes,
Ed25519 verification implements
the seven steps of section 3.1 itself: `ed25519-dalek`'s `verify` and `verify_strict` both
accept a different set of signatures (section 3.1 explains how).

The TypeScript wrapper does only what cannot be done in Rust: `instanceof` checks on
arguments (in a fixed order, the same as in the reference implementation, so the same
argument gives the same error), the opaque JavaScript classes around the WebAssembly objects, and turning
failures into `CryptoError` and `CpaceError`. It never sees secret key bytes.

## The TypeScript reference

Until this module replaced it, the encryption core was a TypeScript implementation on
`@noble/*`. That implementation is kept, test only, in
`packages/crypto-conformance/src/reference`, and `packages/crypto-conformance` runs one
suite against both and differential tests between them (byte-identical outputs, identical
failures, mutual interoperability, identical decisions on mutated inputs). One difference
is known: `randomBytes(n)` for `65536 < n <= 1048576` works here, as the spec says, and
throws a `RangeError` in the reference (a limit of the library it calls).

`@collabmcp/crypto/testing` exports the fixed-randomness helpers used to build test
vectors (`unsafeDeviceKeysFromSecrets`, `unsafeWrapDeviceKeysWithNonce`,
`unsafeSealWithIkmE`, `unsafeOpenWithInfo`, `unsafeCpaceInitiatorWithScalar`,
`unsafeCpaceResponderWithScalar`). They run in a second WebAssembly module; never import
them from production code.

Importing the package instantiates the WebAssembly module (synchronously, from bytes
embedded in the source; no file or network access).

## Secret handling (spec section 9)

`spec/crypto.md` section 9 is the normative summary. In more detail:

**Constant time.** Secret-dependent operations run in WebAssembly, in code written to be
constant time: scalar multiplication on Curve25519, edwards25519 and ristretto255
(`curve25519-dalek`), the all-zero check of DH outputs and every comparison of secrets
(`subtle`), AEAD tag checks. No BigInt arithmetic and no JavaScript code handles secrets.
Verification of signatures uses variable-time arithmetic, on public values only.
What remains: WebAssembly engines do not promise constant-time execution (tiered
compilation, the host CPU), so this is constant-time code, not a guarantee about every
engine.

**Zeroization.** Device keys, CPace scalars and every intermediate secret (DH outputs,
HKDF outputs, the HPKE shared secret, key and nonce, the wrap key and plaintext, the CPace
generator, K, ISK, MAC key and expected tag) are zeroized when dropped (`zeroize`, and the
`zeroize` features of the primitive crates). That alone is not enough, because moving a
value in Rust copies it and only the final location is wiped, so in WebAssembly two more
things happen: a zeroizing allocator clears every heap block when it is freed (this covers
the copies of arguments and results that the bindings make), and every export overwrites
the part of the stack it used before it returns. `src/memory.test.ts` scans the whole
linear memory for known secrets after each kind of operation: a secret is found exactly
once while its handle is alive and not at all afterwards. A CPace session is zeroized and
freed by its first `receive`/`verify`; a device key handle by `disposeDeviceKeys`, or
else when the JavaScript object is garbage collected.
What remains: a handle that is not disposed is wiped when the JavaScript engine collects
it (never, if the process exits first); the stack is cleared to a fixed depth (128 KiB, far more than the
calls use, and checked by the memory test, not proven); byte arrays that cross the API
(the wrapping key and the CPace password the caller passes in, a decrypted plaintext the
caller gets back) are ordinary JavaScript memory owned by the caller. On the native
target only drop-time zeroization applies.

**Secrets outside the handles.** Secret key bytes exist only in the linear memory of the
WebAssembly module. No export of the production module returns them, and none accepts raw
secret keys or caller-chosen randomness (a test checks the export list); the only way out
is `wrapDeviceKeys`. The fixed-randomness helpers live in a second module built with
`unsafe-testing`, with its own memory; keys move between the two modules only in wrapped
form.
What remains: this is still not an isolation boundary against hostile code in the same
JavaScript realm. Such code can reach the linear memory (for example by importing the
generated glue module, or by replacing `WebAssembly.Instance` or `crypto.getRandomValues`
before the package loads). `spec/crypto.md` section 1 already scopes the handle that way.

## Build

`src/generated` is committed, so `bun install`, `bun run check` and CI need no Rust
toolchain. After changing anything under `crate/`, rebuild and commit the result:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked   # must match crate/Cargo.toml

bun run build:wasm   # in packages/crypto: rebuilds src/generated
bun run check:wasm   # fails if src/generated is not what the crate builds to
bun run check:rust   # cargo fmt, clippy (native and wasm32, with and without the test feature), cargo test
```

The build remaps source paths and pins the dependency versions (`Cargo.lock`,
`--locked`), so the same toolchain version gives the same bytes.

## Tests

```sh
cd packages/crypto
bun run check:rust                              # fmt, clippy, unit and integration tests
(cd crate && cargo test --features unsafe-testing)   # the tests alone
bun test packages/crypto                        # the wrapper and the WebAssembly modules (from the repository root)
bun test packages/crypto-conformance            # this module and the reference: shared suite, differential tests
node packages/crypto/scripts/node-smoke.mjs     # plain Node, no Bun APIs
```

- `crate/src`: unit tests next to the code, including every normative vector at every
  intermediate step.
- `crate/tests`: the public API only (needs `--features unsafe-testing`): vectors,
  exhaustive negative tests (every length, every single-bit flip, every version byte,
  every two-byte length prefix, every non-canonical and small-order point), property
  tests (`proptest`) for sign/verify, seal/open, wrap/unwrap and CPace in both roles,
  and zeroization checks.
- `crate/fuzz`: cargo-fuzz targets for every parser of untrusted input (`verify`,
  `open`, `unwrap`, `cpace_responder`, `cpace_initiator`, `connect_secret`). They
  need a nightly toolchain:

  ```sh
  cargo install cargo-fuzz --locked
  cd packages/crypto/crate/fuzz
  cargo +nightly fuzz run verify -- -max_total_time=60
  ```

- `src/memory.test.ts`: scans the linear memory of the WebAssembly modules for known
  secrets after each kind of operation.
- Coverage: `cargo llvm-cov --features unsafe-testing --summary-only` in `crate`
  (`cargo install cargo-llvm-cov`), and `bun test --coverage packages/crypto
  packages/crypto-conformance` for the wrapper.
