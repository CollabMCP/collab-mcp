// @collab-mcp/crypto: the encryption core (spec/crypto.md, spec/pake.md).
// Implemented in Rust (crate/), compiled to WebAssembly (src/generated) and
// wrapped here. The export list is pinned by tests in this package and in
// packages/crypto-conformance.
export const packageName = "@collab-mcp/crypto";

export { constantTimeEqual, randomBytes } from "./bytes.ts";
export {
	CpaceError,
	type CpaceErrorCode,
	CryptoError,
	type CryptoErrorCode,
} from "./errors.ts";
export {
	HPKE_AEAD_ID,
	HPKE_INFO,
	HPKE_KDF_ID,
	HPKE_KEM_ID,
	open,
	type SealedMessage,
	seal,
} from "./hpke.ts";
export {
	DEVICE_ID_PREFIX,
	type DeviceKeys,
	type DevicePublicKeys,
	deviceIdFromSigningKey,
	devicePublicKeys,
	disposeDeviceKeys,
	generateDeviceKeys,
} from "./keys.ts";
export {
	CONFIRMATION_TAG_LENGTH,
	CONNECT_SECRET_DIGITS,
	CPACE_DRAFT,
	CPACE_LIMITS,
	CPACE_SUITE,
	type CpaceInitiator,
	type CpaceInitiatorResult,
	type CpaceParams,
	type CpaceResponder,
	type CpaceResponderResult,
	connectSecretToPassword,
	cpaceInitiator,
	cpaceResponder,
} from "./pake.ts";
export { sign, verify } from "./sign.ts";
export {
	unwrapDeviceKeys,
	WRAPPED_LENGTH,
	WRAPPING_KEY_LENGTH,
	wrapDeviceKeys,
} from "./wrap.ts";
