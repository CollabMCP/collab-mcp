import { assertBytes } from "./bytes.ts";
import { CryptoError, callCrypto } from "./errors.ts";
import type { DeviceKeysHandle } from "./generated/prod/collab_crypto.js";
import { raw } from "./wasm.ts";

/** Length of an Ed25519 secret seed, Ed25519 public key, X25519 secret and public key. */
export const KEY_LENGTH = 32;

/** Domain separation prefix for device IDs (ASCII, no terminator). See spec/crypto.md. */
export const DEVICE_ID_PREFIX = "collab-mcp/v1/device-id";

const CONSTRUCT = Symbol("DeviceKeys.construct");
let readHandle: (keys: DeviceKeys) => DeviceKeysHandle;

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * Opaque handle to one device's private keys (Ed25519 signing + X25519
 * encryption). The secret bytes live only in WebAssembly memory, in one heap
 * block behind a module-private reference held in an ECMAScript private field;
 * the block is zeroized by `disposeDeviceKeys`, or else when the handle is
 * garbage collected (when that happens is up to the engine). They are never
 * exposed by any property, method, JSON or inspect output. The only way to get
 * them out of the module is `wrapDeviceKeys` (encrypted).
 */
class DeviceKeys {
	#handle: DeviceKeysHandle | undefined;
	readonly #signingPublic: Uint8Array;
	readonly #encryptionPublic: Uint8Array;
	readonly #deviceId: string;

	static {
		readHandle = (keys) => {
			const handle = keys.#handle;
			if (handle === undefined) {
				throw new CryptoError("invalid_input", "DeviceKeys were disposed");
			}
			return handle;
		};
	}

	/** Not callable from outside the module (guarded by a module-private symbol). */
	constructor(token: symbol, handle: DeviceKeysHandle) {
		if (token !== CONSTRUCT) {
			throw new TypeError("DeviceKeys cannot be constructed directly");
		}
		this.#handle = handle;
		this.#signingPublic = handle.signingPublicKey();
		this.#encryptionPublic = handle.encryptionPublicKey();
		this.#deviceId = handle.deviceId();
		Object.freeze(this);
	}

	/** Public keys only; returns fresh copies. */
	static publicKeys(keys: DeviceKeys): DevicePublicKeys {
		return {
			signing: keys.#signingPublic.slice(),
			encryption: keys.#encryptionPublic.slice(),
		};
	}

	/** Zeroizes and frees the private keys now. Idempotent. */
	static dispose(keys: DeviceKeys): void {
		const handle = keys.#handle;
		if (handle === undefined) return;
		keys.#handle = undefined;
		handle.free();
	}

	static isDeviceKeys(value: unknown): value is DeviceKeys {
		return typeof value === "object" && value !== null && #handle in value;
	}

	toJSON(): { type: "DeviceKeys"; deviceId: string } {
		return { type: "DeviceKeys", deviceId: this.#deviceId };
	}

	toString(): string {
		return `[DeviceKeys ${this.#deviceId}]`;
	}

	[INSPECT](): string {
		return this.toString();
	}
}

export type { DeviceKeys };

export interface DevicePublicKeys {
	/** Ed25519 public key, 32 bytes. */
	signing: Uint8Array;
	/** X25519 public key, 32 bytes. */
	encryption: Uint8Array;
}

/** Creates a new device identity with fresh random Ed25519 and X25519 keys. */
export function generateDeviceKeys(): DeviceKeys {
	return new DeviceKeys(CONSTRUCT, raw.generateDeviceKeys());
}

/** Returns copies of the device's public keys. */
export function devicePublicKeys(keys: DeviceKeys): DevicePublicKeys {
	assertDeviceKeys(keys);
	return DeviceKeys.publicKeys(keys);
}

/**
 * Device ID: base64url (no padding) of the first 16 bytes of
 * SHA-256(DEVICE_ID_PREFIX || signingPublicKey). Always 22 characters.
 */
export function deviceIdFromSigningKey(signingPublicKey: Uint8Array): string {
	assertBytes(signingPublicKey, "signingPublicKey", KEY_LENGTH);
	return callCrypto(() => raw.deviceIdFromSigningKey(signingPublicKey));
}

/**
 * Zeroizes the device's private keys in WebAssembly memory and frees them, now
 * instead of whenever the garbage collector gets to the handle. Call it when a
 * handle is no longer needed. Afterwards the handle cannot sign, seal, open or
 * be wrapped any more (`invalid_input`); its public keys, device ID and string
 * forms stay available. Disposing twice is harmless.
 */
export function disposeDeviceKeys(keys: DeviceKeys): void {
	assertDeviceKeys(keys);
	DeviceKeys.dispose(keys);
}

// ---- module-internal (not exported from index.ts) ----

export function assertDeviceKeys(value: unknown): asserts value is DeviceKeys {
	if (!DeviceKeys.isDeviceKeys(value)) {
		throw new CryptoError("invalid_input", "expected a DeviceKeys handle");
	}
}

/** Internal: the WebAssembly object behind a handle. Callers must not retain or return it. */
export function deviceKeysHandle(keys: DeviceKeys): DeviceKeysHandle {
	assertDeviceKeys(keys);
	return readHandle(keys);
}

/** Internal: wraps a WebAssembly key object. The only callers are generate and unwrap. */
export function deviceKeysFromHandle(handle: DeviceKeysHandle): DeviceKeys {
	return new DeviceKeys(CONSTRUCT, handle);
}
