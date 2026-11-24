// TEST ONLY. Loads the test build of the WebAssembly module (cargo feature
// `unsafe-testing`), which adds the fixed-randomness entry points. It is a
// separate instance with its own memory: device keys move between it and the
// production module only in wrapped (encrypted) form.
import { decodeBase64 } from "../base64.ts";
import {
	initSync,
	unsafeCpaceInitiatorWithScalar,
	unsafeCpaceResponderWithScalar,
	unsafeOpenWithInfo,
	unsafeRewrapWithNonce,
	unsafeSealWithIkmE,
	unsafeWrapSecrets,
} from "../generated/testing/collab_crypto.js";
import { WASM_BASE64 } from "../generated/testing/wasm-base64.ts";

initSync({ module: decodeBase64(WASM_BASE64) });

export const rawTesting = Object.freeze({
	unsafeCpaceInitiatorWithScalar,
	unsafeCpaceResponderWithScalar,
	unsafeOpenWithInfo,
	unsafeRewrapWithNonce,
	unsafeSealWithIkmE,
	unsafeWrapSecrets,
});
