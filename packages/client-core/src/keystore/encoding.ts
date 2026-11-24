import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { KeystoreError } from "./errors.ts";

export const WRAPPING_KEY_BYTES = 32;
export const KEYCHAIN_SERVICE = "collaboratormcp";

const HEX_KEY = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function assertWrappingKey(key: unknown): asserts key is Uint8Array {
	if (!(key instanceof Uint8Array) || key.length !== WRAPPING_KEY_BYTES) {
		throw new KeystoreError("key_invalid", "wrapping key must be 32 bytes");
	}
}

export function keyToHex(key: Uint8Array): string {
	assertWrappingKey(key);
	return Buffer.from(key).toString("hex");
}

/** Strict: exactly 64 lowercase hex chars (surrounding whitespace ignored). */
export function keyFromHex(text: string): Uint8Array {
	const trimmed = text.trim();
	if (!HEX_KEY.test(trimmed)) {
		throw new KeystoreError("key_invalid", "stored key has an invalid format");
	}
	return new Uint8Array(Buffer.from(trimmed, "hex"));
}

export function isBase64(text: string): boolean {
	return text.length > 0 && text.length % 4 === 0 && BASE64.test(text);
}

export function bytesToBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64");
}

export function base64ToBytes(text: string): Uint8Array {
	const trimmed = text.trim();
	if (!isBase64(trimmed)) {
		throw new KeystoreError("key_invalid", "stored value is not base64");
	}
	return new Uint8Array(Buffer.from(trimmed, "base64"));
}

/** Random bytes in a key reference (hex: 32 lowercase characters). */
export const KEY_REF_BYTES = 16;
const KEY_REF = /^[0-9a-f]{32}$/;

/**
 * New random key reference. It names the stored wrapping key (keychain
 * account, key file name) and is kept on the device row, so the key is found
 * by the row and never by the spelling of the data-dir path.
 */
export function newKeyRef(): string {
	return randomBytes(KEY_REF_BYTES).toString("hex");
}

export function isKeyRef(value: unknown): value is string {
	return typeof value === "string" && KEY_REF.test(value);
}

/** Throws unless `value` is a key reference; it is also used as a CLI token. */
export function assertKeyRef(value: unknown): asserts value is string {
	if (!isKeyRef(value)) {
		throw new KeystoreError("key_invalid", "invalid key reference");
	}
}
