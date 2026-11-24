export const packageName = "@collab-mcp/crypto (typescript reference)";

export { constantTimeEqual, randomBytes } from "./bytes.ts";
export { CryptoError, type CryptoErrorCode } from "./errors.ts";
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
export * from "./pake/index.ts";
export { sign, verify } from "./sign.ts";
export {
	unwrapDeviceKeys,
	WRAPPED_LENGTH,
	WRAPPING_KEY_LENGTH,
	wrapDeviceKeys,
} from "./wrap.ts";
