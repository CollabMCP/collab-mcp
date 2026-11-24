# @collab-mcp/crypto-conformance

Test-only package (private, never published). It holds:

- the conformance suite of the encryption core, `@collab-mcp/crypto` (Rust compiled to
  WebAssembly), and
- `src/reference`: an independent TypeScript implementation of the same specification on
  `@noble/*`. It was the production implementation until the Rust module replaced it and
  is kept only as a second opinion for differential testing. Nothing outside this package
  imports it, and `@noble/*` is a dependency of this package only.

## What is tested

- `src/api.ts`: the API of the encryption core as one structural type, generic in the
  opaque device key handle. The package and the reference are both assigned to it without
  a cast, so the type checker proves they have the same API.
- `src/suite.ts`, run by `src/conformance.test.ts` once per implementation: every
  function of the public API, the normative vectors of `spec/test-vectors`
  (`crypto.json`, RFC 8032, RFC 7748, RFC 9180 A.2.3, the Ed25519 edge cases, the CPace
  draft vectors with the local confirmation tag known answers, the crypto inputs of
  `connect.json`), every length of every fixed-size argument, and the negative cases of
  the spec.
- `src/differential.test.ts`: the same inputs go to both implementations and must give
  byte-identical outputs or the same failure (error class, code and message):
  - every combination of valid and invalid arguments of each function (error precedence),
    including disposed handles,
  - random keys, messages, wrapping keys, nonces, `ikmE` and `info` (deterministic outputs
    are compared byte for byte),
  - keys, signatures, sealed messages and CPace runs produced by one implementation and
    consumed by the other, in all four pairings,
  - randomly mutated signatures, public keys, sealed messages, wrapped blobs, CPace
    messages and confirmation tags (same accept or reject decision).

  Known divergence, documented by a test: `randomBytes(n)` for `65536 < n <= 1048576`
  works in the package as `spec/crypto.md` section 7 says, and throws a `RangeError` in
  the reference.

The differential inputs come from a seeded generator, so a failure can be reproduced:

```sh
bun test packages/crypto-conformance
COLLAB_CRYPTO_CONFORMANCE_SEED=random bun test packages/crypto-conformance
COLLAB_CRYPTO_CONFORMANCE_SEED=12345 COLLAB_CRYPTO_CONFORMANCE_ITERATIONS=25 \
  bun test packages/crypto-conformance --timeout 300000
```
