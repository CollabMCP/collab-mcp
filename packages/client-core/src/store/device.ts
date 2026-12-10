import {
	constantTimeEqual,
	type DeviceKeys,
	type DevicePublicKeys,
	deviceIdFromSigningKey,
	devicePublicKeys,
	disposeDeviceKeys,
	generateDeviceKeys,
	randomBytes,
	unwrapDeviceKeys,
	WRAPPING_KEY_LENGTH,
	wrapDeviceKeys,
} from "@collabmcp/crypto";
import { deriveMlsKey } from "@collabmcp/crypto/mls";
import { isKeyRef, newKeyRef } from "../keystore/encoding.ts";
import type { KeyStorageKind, Keystore } from "../keystore/types.ts";
import type { Db } from "./db.ts";
import { StoreError } from "./errors.ts";
import type { Store } from "./store.ts";

const MAX_REASON_LENGTH = 512;

export interface DeviceRecord {
	deviceId: string;
	/**
	 * Public keys from the row. `readDevice` verifies that the device id
	 * matches the signing key; the encryption key is only proven to belong to
	 * the device by `openDevice` (which unwraps the private keys).
	 */
	publicKeys: DevicePublicKeys;
	keyStorage: KeyStorageKind;
	/** Random name of the stored wrapping key (keychain account, file name). */
	keyRef: string;
	/**
	 * Why the wrapping key is in the owner-only file instead of the OS
	 * keychain (null when it is in the keychain). Show it as a warning.
	 */
	keyStorageWarning: string | null;
	/** Unix time in milliseconds. */
	createdAt: number;
}

export interface DeviceIdentity extends DeviceRecord {
	/** Opaque handle; the private keys never leave the crypto module unwrapped. */
	keys: DeviceKeys;
	/**
	 * The MLS key (group states and the MLS identity), derived from the keychain
	 * root secret with its own label (crypto.md 5a). Wiped by `closeDevice`.
	 */
	mlsKey: Uint8Array;
	/** True when this call created the device. */
	created: boolean;
}

interface DeviceRow extends DeviceRecord {
	wrapped: Uint8Array;
}

function asBytes(value: unknown, length?: number): Uint8Array {
	if (
		!(value instanceof Uint8Array) ||
		(length !== undefined && value.length !== length)
	) {
		throw new StoreError("device_corrupt", "bad key column");
	}
	return new Uint8Array(value);
}

function readDeviceRow(db: Db): DeviceRow | undefined {
	const row = db
		.prepare(
			"SELECT device_id, signing_public_key, encryption_public_key, wrapped_keys, key_storage, key_ref, key_fallback_reason, created_at FROM device WHERE singleton = 1",
		)
		.get();
	if (!row) return undefined;
	const kind = row.key_storage;
	if (kind !== "keychain" && kind !== "file") {
		throw new StoreError("device_corrupt", "bad key storage kind");
	}
	if (typeof row.device_id !== "string") {
		throw new StoreError("device_corrupt", "bad device id");
	}
	if (!isKeyRef(row.key_ref)) {
		throw new StoreError("device_corrupt", "bad key reference");
	}
	const reason = row.key_fallback_reason;
	if (reason !== null && typeof reason !== "string") {
		throw new StoreError("device_corrupt", "bad key fallback reason");
	}
	const signing = asBytes(row.signing_public_key, 32);
	// The id is derived from the signing key; a row where they disagree is
	// tampered or corrupt.
	if (deviceIdFromSigningKey(signing) !== row.device_id) {
		throw new StoreError("device_corrupt", "device id does not match its key");
	}
	return {
		deviceId: row.device_id,
		publicKeys: {
			signing,
			encryption: asBytes(row.encryption_public_key, 32),
		},
		wrapped: asBytes(row.wrapped_keys),
		keyStorage: kind,
		keyRef: row.key_ref,
		keyStorageWarning:
			kind === "file" ? (reason ?? "key kept in a file") : null,
		createdAt: Number(row.created_at),
	};
}

/**
 * The stored device (public data only), or undefined before first use. The
 * device id is checked against the signing key; throws `device_corrupt`
 * when they disagree.
 */
export function readDevice(store: Store): DeviceRecord | undefined {
	const row = readDeviceRow(store.db);
	if (!row) return undefined;
	const { wrapped: _wrapped, ...record } = row;
	return record;
}

async function unwrapRow(
	row: DeviceRow,
	keystore: Keystore,
): Promise<DeviceIdentity> {
	const wrappingKey = await keystore.loadWrappingKey(
		row.keyStorage,
		row.keyRef,
	);
	let keys: DeviceKeys;
	let mlsKey: Uint8Array;
	try {
		keys = unwrapDeviceKeys(row.wrapped, wrappingKey);
		mlsKey = deriveMlsKey(wrappingKey);
	} finally {
		wrappingKey.fill(0);
	}
	// Fail closed if the row's public data does not belong to the wrapped keys.
	// Keys that are not returned are wiped, also when a check throws.
	let pub: ReturnType<typeof devicePublicKeys>;
	try {
		pub = devicePublicKeys(keys);
		const matches =
			constantTimeEqual(pub.signing, row.publicKeys.signing) &&
			constantTimeEqual(pub.encryption, row.publicKeys.encryption) &&
			deviceIdFromSigningKey(pub.signing) === row.deviceId;
		if (!matches) {
			throw new StoreError(
				"device_corrupt",
				"keys do not match the device row",
			);
		}
	} catch (error) {
		disposeDeviceKeys(keys);
		mlsKey.fill(0);
		throw error;
	}
	const { wrapped: _wrapped, ...record } = row;
	return { ...record, publicKeys: pub, keys, mlsKey, created: false };
}

/**
 * Wipes the private keys of an opened device from memory. Call it when the
 * identity is no longer needed; the public record stays readable, the keys
 * cannot sign or decrypt any more. Calling it twice is harmless.
 */
export function closeDevice(device: DeviceIdentity): void {
	disposeDeviceKeys(device.keys);
	device.mlsKey.fill(0);
}

/**
 * Returns this device's identity. On first use creates the device keys and a
 * fresh wrapping key stored under a new random key reference. The (possibly
 * slow) keystore call runs before any lock is taken; the device row is then
 * inserted in a short synchronous IMMEDIATE transaction that re-checks for a
 * row first. Processes racing on a new store therefore end with exactly one
 * device: a loser discards its own key (it is under its own reference, so it
 * never touches the winner's) and unwraps the winner's keys. Only wrapped
 * keys are ever stored.
 */
export async function openDevice(
	store: Store,
	keystore: Keystore,
): Promise<DeviceIdentity> {
	store.assertCurrent();
	const existing = readDeviceRow(store.db);
	if (existing) return unwrapRow(existing, keystore);

	const keys = generateDeviceKeys();
	const keyRef = newKeyRef();
	const wrappingKey = randomBytes(WRAPPING_KEY_LENGTH);
	let wrapped: Uint8Array;
	let mlsKey: Uint8Array;
	let kind: KeyStorageKind;
	let reason: string | null = null;
	try {
		const saved = await keystore.saveWrappingKey(wrappingKey, keyRef);
		kind = saved.kind;
		if (kind === "file") {
			reason = (saved.fallbackReason ?? "key kept in a file").slice(
				0,
				MAX_REASON_LENGTH,
			);
		}
		wrapped = wrapDeviceKeys(keys, wrappingKey);
		mlsKey = deriveMlsKey(wrappingKey);
	} catch (error) {
		disposeDeviceKeys(keys);
		throw error;
	} finally {
		wrappingKey.fill(0);
	}
	const pub = devicePublicKeys(keys);
	const row: DeviceRow = {
		deviceId: deviceIdFromSigningKey(pub.signing),
		publicKeys: pub,
		wrapped,
		keyStorage: kind,
		keyRef,
		keyStorageWarning: reason,
		createdAt: Date.now(),
	};

	let winner: DeviceRow | undefined;
	try {
		winner = store.db.transaction((tx) => {
			const again = readDeviceRow(tx);
			if (again) return again;
			tx.prepare(
				"INSERT INTO device (singleton, device_id, signing_public_key, encryption_public_key, wrapped_keys, key_storage, key_ref, key_fallback_reason, created_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
			).run(
				row.deviceId,
				pub.signing,
				pub.encryption,
				wrapped,
				kind,
				keyRef,
				reason,
				row.createdAt,
			);
			return undefined;
		});
	} catch (error) {
		disposeDeviceKeys(keys);
		mlsKey.fill(0);
		await keystore.discardWrappingKey(kind, keyRef);
		throw error;
	}
	if (winner) {
		// Another process created the device first: these keys are never used.
		disposeDeviceKeys(keys);
		mlsKey.fill(0);
		await keystore.discardWrappingKey(kind, keyRef);
		return unwrapRow(winner, keystore);
	}
	const { wrapped: _wrapped, ...record } = row;
	return { ...record, keys, mlsKey, created: true };
}
