import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
	assertBytes,
	base64UrlEncode,
	copyBytes,
	randomBytes,
	wipe,
} from "./bytes.ts";
import { CryptoError } from "./errors.ts";

/** Length of an Ed25519 secret seed, Ed25519 public key, X25519 secret and public key. */
export const KEY_LENGTH = 32;

/** Domain separation prefix for device IDs (ASCII, no terminator). See spec/crypto.md. */
export const DEVICE_ID_PREFIX = "collab-mcp/v1/device-id";
const DEVICE_ID_PREFIX_BYTES = utf8ToBytes(DEVICE_ID_PREFIX);

interface DeviceSecrets {
	/** Ed25519 32-byte secret seed (RFC 8032 "private key"). */
	readonly signingSeed: Uint8Array;
	/** X25519 32-byte secret scalar (RFC 7748, unclamped as generated). */
	readonly encryptionSecret: Uint8Array;
}

const CONSTRUCT = Symbol("DeviceKeys.construct");
let readSecrets: (keys: DeviceKeys) => DeviceSecrets;

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * Opaque handle to one device's private keys (Ed25519 signing + X25519
 * encryption). Secret bytes live in ECMAScript private fields and are never
 * exposed by any property, method, JSON or inspect output. The only way to get
 * them out of the module is `wrapDeviceKeys` (encrypted).
 */
class DeviceKeys {
	readonly #signingSeed: Uint8Array;
	readonly #encryptionSecret: Uint8Array;
	readonly #signingPublic: Uint8Array;
	readonly #encryptionPublic: Uint8Array;
	#disposed = false;

	static {
		readSecrets = (keys) => {
			if (keys.#disposed) {
				throw new CryptoError("invalid_input", "DeviceKeys were disposed");
			}
			return {
				signingSeed: keys.#signingSeed,
				encryptionSecret: keys.#encryptionSecret,
			};
		};
	}

	/** Not callable from outside the module (guarded by a module-private symbol). */
	constructor(
		token: symbol,
		signingSeed: Uint8Array,
		encryptionSecret: Uint8Array,
	) {
		if (token !== CONSTRUCT) {
			throw new TypeError("DeviceKeys cannot be constructed directly");
		}
		this.#signingSeed = copyBytes(signingSeed);
		this.#encryptionSecret = copyBytes(encryptionSecret);
		this.#signingPublic = ed25519.getPublicKey(this.#signingSeed);
		this.#encryptionPublic = x25519.getPublicKey(this.#encryptionSecret);
		Object.freeze(this);
	}

	/** Public keys only; returns fresh copies. */
	static publicKeys(keys: DeviceKeys): DevicePublicKeys {
		return {
			signing: copyBytes(keys.#signingPublic),
			encryption: copyBytes(keys.#encryptionPublic),
		};
	}

	/** Wipes the secret buffers (best effort in JavaScript). Idempotent. */
	static dispose(keys: DeviceKeys): void {
		keys.#disposed = true;
		wipe(keys.#signingSeed);
		wipe(keys.#encryptionSecret);
	}

	static isDeviceKeys(value: unknown): value is DeviceKeys {
		return typeof value === "object" && value !== null && #signingSeed in value;
	}

	toJSON(): { type: "DeviceKeys"; deviceId: string } {
		return {
			type: "DeviceKeys",
			deviceId: deviceIdFromSigningKey(this.#signingPublic),
		};
	}

	toString(): string {
		return `[DeviceKeys ${deviceIdFromSigningKey(this.#signingPublic)}]`;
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
	return new DeviceKeys(
		CONSTRUCT,
		randomBytes(KEY_LENGTH),
		randomBytes(KEY_LENGTH),
	);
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
	const digest = sha256(concatBytes(DEVICE_ID_PREFIX_BYTES, signingPublicKey));
	return base64UrlEncode(digest.subarray(0, 16));
}

/** Wipes the device's private keys; the handle cannot be used with them afterwards. */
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

/** Internal: secret bytes of a handle. Callers must not retain or return them. */
export function deviceSecrets(keys: DeviceKeys): DeviceSecrets {
	assertDeviceKeys(keys);
	return readSecrets(keys);
}

/**
 * Internal: builds a handle from raw secrets. The only production caller is
 * `unwrapDeviceKeys`; tests use `unsafeDeviceKeysFromSecrets` from
 * src/testing/unsafe-deterministic.ts.
 */
export function deviceKeysFromSecrets(
	signingSeed: Uint8Array,
	encryptionSecret: Uint8Array,
): DeviceKeys {
	assertBytes(signingSeed, "signingSeed", KEY_LENGTH);
	assertBytes(encryptionSecret, "encryptionSecret", KEY_LENGTH);
	return new DeviceKeys(CONSTRUCT, signingSeed, encryptionSecret);
}
