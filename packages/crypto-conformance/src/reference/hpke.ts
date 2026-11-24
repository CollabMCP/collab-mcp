/**
 * RFC 9180 HPKE, mode_auth (0x02), single-shot, for exactly one suite:
 * DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / ChaCha20Poly1305.
 *
 * Composed only from audited @noble primitives (x25519, HKDF-SHA256,
 * ChaCha20-Poly1305). The structure follows RFC 9180 sections 4 (DHKEM),
 * 5.1 (KeySchedule) and 6.1 (single-shot API) step by step. The RFC 9180 A.2.3
 * vector and spec/test-vectors/crypto.json pin every step byte for byte.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { expand, extract } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
	assertBytes,
	concatSecret,
	copyBytes,
	randomBytes,
	wipe,
} from "./bytes.ts";
import { CryptoError } from "./errors.ts";
import {
	type DeviceKeys,
	devicePublicKeys,
	deviceSecrets,
	KEY_LENGTH,
} from "./keys.ts";

/**
 * HPKE suite (RFC 9180): DHKEM(X25519, HKDF-SHA256) 0x0020, HKDF-SHA256 0x0001,
 * ChaCha20Poly1305 0x0003. Mode: mode_auth (0x02), single-shot.
 */
export const HPKE_KEM_ID = 0x0020;
export const HPKE_KDF_ID = 0x0001;
export const HPKE_AEAD_ID = 0x0003;
const MODE_AUTH = 0x02;

/** HPKE `info` for message sealing (ASCII). See spec/crypto.md. */
export const HPKE_INFO = "collab-mcp/v1/hpke-auth/message";
const HPKE_INFO_BYTES = utf8ToBytes(HPKE_INFO);

/** Size of `enc` (the encapsulated X25519 ephemeral public key). */
export const HPKE_ENC_LENGTH = 32;
/** AEAD tag length; a ciphertext is plaintext length + 16. */
export const HPKE_TAG_LENGTH = 16;

const N_SECRET = 32; // DHKEM(X25519, HKDF-SHA256) Nsecret
const N_K = 32; // ChaCha20Poly1305 Nk
const N_N = 12; // ChaCha20Poly1305 Nn

function i2osp(n: number, length: number): Uint8Array {
	const out = new Uint8Array(length);
	for (let i = length - 1, v = n; i >= 0; i--, v >>>= 8) out[i] = v & 0xff;
	return out;
}

const EMPTY = new Uint8Array(0);
const HPKE_V1 = utf8ToBytes("HPKE-v1");
// RFC 9180 4.1: suite_id = "KEM" || I2OSP(kem_id, 2)
const KEM_SUITE_ID = concatBytes(utf8ToBytes("KEM"), i2osp(HPKE_KEM_ID, 2));
// RFC 9180 5.1: suite_id = "HPKE" || I2OSP(kem_id, 2) || I2OSP(kdf_id, 2) || I2OSP(aead_id, 2)
const HPKE_SUITE_ID = concatBytes(
	utf8ToBytes("HPKE"),
	i2osp(HPKE_KEM_ID, 2),
	i2osp(HPKE_KDF_ID, 2),
	i2osp(HPKE_AEAD_ID, 2),
);
const L_EAE_PRK = utf8ToBytes("eae_prk");
const L_SHARED_SECRET = utf8ToBytes("shared_secret");
const L_DKP_PRK = utf8ToBytes("dkp_prk");
const L_SK = utf8ToBytes("sk");
const L_PSK_ID_HASH = utf8ToBytes("psk_id_hash");
const L_INFO_HASH = utf8ToBytes("info_hash");
const L_SECRET = utf8ToBytes("secret");
const L_KEY = utf8ToBytes("key");
const L_BASE_NONCE = utf8ToBytes("base_nonce");

/** RFC 9180 4: LabeledExtract(salt, label, ikm). */
function labeledExtract(
	suiteId: Uint8Array,
	salt: Uint8Array,
	label: Uint8Array,
	ikm: Uint8Array,
): Uint8Array {
	const labeledIkm = concatSecret(HPKE_V1, suiteId, label, ikm);
	try {
		return extract(sha256, labeledIkm, salt);
	} finally {
		wipe(labeledIkm);
	}
}

/** RFC 9180 4: LabeledExpand(prk, label, info, L). */
function labeledExpand(
	suiteId: Uint8Array,
	prk: Uint8Array,
	label: Uint8Array,
	info: Uint8Array,
	length: number,
): Uint8Array {
	const labeledInfo = concatBytes(
		i2osp(length, 2),
		HPKE_V1,
		suiteId,
		label,
		info,
	);
	return expand(sha256, prk, labeledInfo, length);
}

/**
 * X25519 DH. Fails on a low-order public key (noble rejects them before the
 * ladder) and, as RFC 9180 7.1.4 requires, on an all-zero output.
 */
function dh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
	const out = x25519.getSharedSecret(secretKey, publicKey);
	let acc = 0;
	for (let i = 0; i < out.length; i++) acc |= out[i] as number;
	if (out.length !== KEY_LENGTH || acc === 0) {
		wipe(out);
		throw new Error("DH output is zero");
	}
	return out;
}

/**
 * RFC 9180 4.1: ExtractAndExpand(dh1 || dh2, kem_context). Wipes the DH
 * outputs and the intermediate secrets.
 */
function authSharedSecret(
	dh1: Uint8Array,
	dh2: Uint8Array,
	kemContext: Uint8Array,
): Uint8Array {
	const dhs = concatSecret(dh1, dh2);
	wipe(dh1);
	wipe(dh2);
	let eaePrk: Uint8Array | undefined;
	try {
		eaePrk = labeledExtract(KEM_SUITE_ID, EMPTY, L_EAE_PRK, dhs);
		return labeledExpand(
			KEM_SUITE_ID,
			eaePrk,
			L_SHARED_SECRET,
			kemContext,
			N_SECRET,
		);
	} finally {
		wipe(dhs);
		if (eaePrk) wipe(eaePrk);
	}
}

/**
 * RFC 9180 5.1 KeySchedule for mode_auth with the default (empty) psk and
 * psk_id. Returns the AEAD key and base_nonce; the single-shot API uses
 * sequence number 0, so the nonce is base_nonce. The exporter secret is not
 * derived (unused).
 */
function keyScheduleAuth(
	sharedSecret: Uint8Array,
	info: Uint8Array,
): { key: Uint8Array; nonce: Uint8Array } {
	const pskIdHash = labeledExtract(HPKE_SUITE_ID, EMPTY, L_PSK_ID_HASH, EMPTY);
	const infoHash = labeledExtract(HPKE_SUITE_ID, EMPTY, L_INFO_HASH, info);
	const context = concatBytes(Uint8Array.of(MODE_AUTH), pskIdHash, infoHash);
	// secret = LabeledExtract(shared_secret, "secret", psk) with psk = ""
	const secret = labeledExtract(HPKE_SUITE_ID, sharedSecret, L_SECRET, EMPTY);
	try {
		return {
			key: labeledExpand(HPKE_SUITE_ID, secret, L_KEY, context, N_K),
			nonce: labeledExpand(HPKE_SUITE_ID, secret, L_BASE_NONCE, context, N_N),
		};
	} finally {
		wipe(secret);
	}
}

export interface SealedMessage {
	/** Encapsulated ephemeral public key (32 bytes). */
	enc: Uint8Array;
	/** AEAD ciphertext including the 16-byte tag. */
	ciphertext: Uint8Array;
}

/**
 * HPKE Auth mode seal: encrypts `plaintext` to `recipientEncryptionPublicKey`,
 * authenticated by the sender's static X25519 key. `aad` is authenticated but
 * not encrypted.
 */
export function seal(
	senderKeys: DeviceKeys,
	recipientEncryptionPublicKey: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array,
): Promise<SealedMessage> {
	return sealWithInfo(
		senderKeys,
		recipientEncryptionPublicKey,
		plaintext,
		aad,
		HPKE_INFO_BYTES,
	);
}

/**
 * HPKE Auth mode open. Throws CryptoError("open_failed") if the ciphertext was
 * not produced by the holder of `senderEncryptionPublicKey` for this recipient
 * with this aad, or was modified.
 */
export function open(
	recipientKeys: DeviceKeys,
	senderEncryptionPublicKey: Uint8Array,
	enc: Uint8Array,
	ciphertext: Uint8Array,
	aad: Uint8Array,
): Promise<Uint8Array> {
	return openWithInfo(
		recipientKeys,
		senderEncryptionPublicKey,
		enc,
		ciphertext,
		aad,
		HPKE_INFO_BYTES,
	);
}

// ---- module-internal (not exported from index.ts) ----

/** Internal: seal with an explicit `info` and a fresh random ephemeral key. */
export async function sealWithInfo(
	senderKeys: DeviceKeys,
	recipientEncryptionPublicKey: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array,
	info: Uint8Array,
): Promise<SealedMessage> {
	// RFC 9180 7.1.2: an X25519 private key is 32 uniformly random bytes.
	const ephemeralSecret = randomBytes(KEY_LENGTH);
	try {
		return unsafeSealWithEphemeral(
			senderKeys,
			recipientEncryptionPublicKey,
			plaintext,
			aad,
			info,
			ephemeralSecret,
		);
	} finally {
		wipe(ephemeralSecret);
	}
}

/**
 * Internal, UNSAFE: seal with a caller-chosen ephemeral secret. Reusing an
 * ephemeral secret for two plaintexts to the same recipient reuses the ChaCha20
 * keystream. The only production caller is `sealWithInfo` (fresh random
 * secret); tests go through src/testing/unsafe-deterministic.ts.
 */
export function unsafeSealWithEphemeral(
	senderKeys: DeviceKeys,
	recipientEncryptionPublicKey: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array,
	info: Uint8Array,
	ephemeralSecret: Uint8Array,
): SealedMessage {
	assertBytes(
		recipientEncryptionPublicKey,
		"recipientEncryptionPublicKey",
		KEY_LENGTH,
	);
	assertBytes(plaintext, "plaintext");
	assertBytes(aad, "aad");
	assertBytes(info, "info");
	assertBytes(ephemeralSecret, "ephemeralSecret", KEY_LENGTH);
	const pkS = devicePublicKeys(senderKeys).encryption;
	const skS = copyBytes(deviceSecrets(senderKeys).encryptionSecret);
	const skE = copyBytes(ephemeralSecret);
	const pkR = copyBytes(recipientEncryptionPublicKey);
	let sharedSecret: Uint8Array | undefined;
	let key: Uint8Array | undefined;
	let nonce: Uint8Array | undefined;
	try {
		// RFC 9180 4.1 AuthEncap(pkR, skS)
		const enc = x25519.getPublicKey(skE);
		const dh1 = dh(skE, pkR);
		const dh2 = dh(skS, pkR);
		sharedSecret = authSharedSecret(dh1, dh2, concatBytes(enc, pkR, pkS));
		// RFC 9180 6.1 SealAuth: KeyScheduleS(mode_auth, shared_secret, info, "", "")
		({ key, nonce } = keyScheduleAuth(sharedSecret, info));
		const ciphertext = chacha20poly1305(key, nonce, copyBytes(aad)).encrypt(
			copyBytes(plaintext),
		);
		return { enc, ciphertext };
	} catch {
		throw new CryptoError("seal_failed", "HPKE seal failed");
	} finally {
		wipe(skS);
		wipe(skE);
		if (sharedSecret) wipe(sharedSecret);
		if (key) wipe(key);
		if (nonce) wipe(nonce);
	}
}

/** Internal: open with an explicit `info`. */
export async function openWithInfo(
	recipientKeys: DeviceKeys,
	senderEncryptionPublicKey: Uint8Array,
	enc: Uint8Array,
	ciphertext: Uint8Array,
	aad: Uint8Array,
	info: Uint8Array,
): Promise<Uint8Array> {
	assertBytes(
		senderEncryptionPublicKey,
		"senderEncryptionPublicKey",
		KEY_LENGTH,
	);
	assertBytes(enc, "enc");
	assertBytes(ciphertext, "ciphertext");
	assertBytes(aad, "aad");
	assertBytes(info, "info");
	if (enc.length !== HPKE_ENC_LENGTH || ciphertext.length < HPKE_TAG_LENGTH) {
		throw new CryptoError("open_failed", "HPKE open failed");
	}
	const pkR = devicePublicKeys(recipientKeys).encryption;
	const skR = copyBytes(deviceSecrets(recipientKeys).encryptionSecret);
	const pkE = copyBytes(enc);
	const pkS = copyBytes(senderEncryptionPublicKey);
	let sharedSecret: Uint8Array | undefined;
	let key: Uint8Array | undefined;
	let nonce: Uint8Array | undefined;
	try {
		// RFC 9180 4.1 AuthDecap(enc, skR, pkS)
		const dh1 = dh(skR, pkE);
		const dh2 = dh(skR, pkS);
		sharedSecret = authSharedSecret(dh1, dh2, concatBytes(pkE, pkR, pkS));
		// RFC 9180 6.1 OpenAuth: KeyScheduleR(mode_auth, shared_secret, info, "", "")
		({ key, nonce } = keyScheduleAuth(sharedSecret, info));
		return chacha20poly1305(key, nonce, copyBytes(aad)).decrypt(
			copyBytes(ciphertext),
		);
	} catch {
		throw new CryptoError("open_failed", "HPKE open failed");
	} finally {
		wipe(skR);
		if (sharedSecret) wipe(sharedSecret);
		if (key) wipe(key);
		if (nonce) wipe(nonce);
	}
}

/**
 * Internal: RFC 9180 7.1.3 DeriveKeyPair(ikm) for DHKEM(X25519, HKDF-SHA256),
 * returning only the secret key. Used to reproduce test vectors (fixed
 * ephemeral input keying material); never on a production path.
 */
export function deriveX25519Secret(ikm: Uint8Array): Uint8Array {
	assertBytes(ikm, "ikm");
	const dkpPrk = labeledExtract(KEM_SUITE_ID, EMPTY, L_DKP_PRK, ikm);
	try {
		return labeledExpand(KEM_SUITE_ID, dkpPrk, L_SK, EMPTY, N_SECRET);
	} finally {
		wipe(dkpPrk);
	}
}
