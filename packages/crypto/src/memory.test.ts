// Zeroization checks: scans the whole linear memory of the WebAssembly modules
// for known secrets after each kind of operation. A secret may be present
// exactly once while its handle is alive (the heap block of the handle) and not
// at all afterwards; everything else (stack copies, argument copies, derived
// keys) must be gone when the call returns.
//
// The tests reach the memory through the generated glue (`initSync()` returns
// the already initialised instance), which the wrapper deliberately does not
// pass on.
import { describe, expect, test } from "bun:test";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import * as prodGlue from "./generated/prod/collab_crypto.js";
import * as testingGlue from "./generated/testing/collab_crypto.js";
import {
	connectSecretToPassword,
	cpaceInitiator,
	cpaceResponder,
	devicePublicKeys,
	disposeDeviceKeys,
	generateDeviceKeys,
	open,
	seal,
	sign,
	unwrapDeviceKeys,
	wrapDeviceKeys,
} from "./index.ts";
import {
	unsafeCpaceInitiatorWithScalar,
	unsafeCpaceResponderWithScalar,
	unsafeDeviceKeysFromSecrets,
	unsafeSealWithIkmE,
	unsafeWrapDeviceKeysWithNonce,
} from "./testing/unsafe-deterministic.ts";

// Importing index.ts and the testing module above has initialised both modules.
// The argument is ignored once a module is initialised.
const NOTHING = { module: new Uint8Array(0) };
const prodMemory = prodGlue.initSync(NOTHING).memory;
const testingMemory = testingGlue.initSync(NOTHING).memory;

function random(n: number): Uint8Array {
	return crypto.getRandomValues(new Uint8Array(n));
}

/** Number of places where the first 16 bytes of `needle` occur in `memory`. */
function occurrences(memory: WebAssembly.Memory, needle: Uint8Array): number {
	const hay = Buffer.from(memory.buffer);
	const pattern = Buffer.from(needle.subarray(0, Math.min(16, needle.length)));
	let count = 0;
	let at = hay.indexOf(pattern);
	while (at >= 0) {
		count++;
		at = hay.indexOf(pattern, at + 1);
	}
	return count;
}

function clamp(secret: Uint8Array): Uint8Array {
	const out = secret.slice();
	out[0] = (out[0] as number) & 248;
	out[31] = ((out[31] as number) & 127) | 64;
	return out;
}

// Secrets derived inside the module, recomputed here with an independent
// library (test only) so the scan can look for them too.
function wrapAeadKey(wrappingKey: Uint8Array): Uint8Array {
	return hkdf(
		sha256,
		wrappingKey,
		new Uint8Array(0),
		new TextEncoder().encode("collab-mcp/v1/wrap-key"),
		32,
	);
}

/** The expanded Ed25519 secret: the clamped scalar and the nonce prefix. */
function expandedSigningKey(seed: Uint8Array): Uint8Array[] {
	const digest = sha512(seed);
	return [clamp(digest.subarray(0, 32)), digest.slice(32)];
}

describe("no secret is left behind in WebAssembly memory", () => {
	test("the scan finds what it should find", () => {
		// Control: a public key of a live handle is in memory, so the scan works.
		const keys = generateDeviceKeys();
		expect(
			occurrences(prodMemory, devicePublicKeys(keys).signing),
		).toBeGreaterThan(0);
	});

	test("device keys: one copy while the handle lives, none after it is freed", async () => {
		const seed = random(32);
		const secret = random(32);
		// The scan compares the first 16 bytes, and clamping changes only bytes 0
		// and 31: unless the low three bits of byte 0 are set, the clamped scalar
		// would match the (legitimately present) secret itself, and the test would
		// fail in 1 run out of 8 without any leftover.
		secret[0] = (secret[0] as number) | 7;
		expect(clamp(secret).subarray(0, 16)).not.toEqual(secret.subarray(0, 16));
		const wrappingKey = random(32);
		const secrets = [seed, secret, clamp(secret), wrappingKey];

		// Built in the test module, moved to the production module wrapped.
		const blob = (() => {
			const keys = unsafeDeviceKeysFromSecrets(seed, secret);
			return unsafeWrapDeviceKeysWithNonce(keys, wrappingKey, random(24));
		})();
		// The test module only ever held temporaries.
		for (const s of secrets) expect(occurrences(testingMemory, s)).toBe(0);

		const before = [seed, secret].map((s) => occurrences(prodMemory, s));
		const handle = prodGlue.unwrapDeviceKeys(blob, wrappingKey);
		const live = (): number[] =>
			[seed, secret].map((s) => occurrences(prodMemory, s));
		// `before` counts the handle made by unsafeDeviceKeysFromSecrets above,
		// which is freed only when the garbage collector gets to it.
		expect(live()).toEqual(before.map((n) => n + 1));
		expect(occurrences(prodMemory, clamp(secret))).toBe(0);
		expect(occurrences(prodMemory, wrappingKey)).toBe(0);

		// Use the keys in every way: nothing but the handle's own copy remains.
		const message = random(100);
		prodGlue.sign(handle, message);
		const peer = generateDeviceKeys();
		const peerPublic = devicePublicKeys(peer).encryption;
		const plaintext = random(48);
		const sealed = prodGlue.seal(handle, peerPublic, plaintext, random(3));
		expect(sealed.length).toBe(32 + 48 + 16);
		const otherKey = random(32);
		prodGlue.wrapDeviceKeys(handle, otherKey);
		expect(live()).toEqual(before.map((n) => n + 1));
		const derived = [
			...expandedSigningKey(seed),
			x25519.getSharedSecret(secret, peerPublic),
			wrapAeadKey(wrappingKey),
			wrapAeadKey(otherKey),
		];
		for (const s of [
			clamp(secret),
			wrappingKey,
			otherKey,
			plaintext,
			...derived,
		]) {
			expect(occurrences(prodMemory, s)).toBe(0);
		}
		// The same derived values never stayed in the test module either.
		for (const s of derived) expect(occurrences(testingMemory, s)).toBe(0);

		handle.free();
		expect(live()).toEqual(before);
	});

	test("seal, open and sign leave no plaintext or ephemeral input", async () => {
		const alice = generateDeviceKeys();
		const bob = generateDeviceKeys();
		const plaintext = random(64);
		const aad = random(8);
		const sealed = await seal(
			alice,
			devicePublicKeys(bob).encryption,
			plaintext,
			aad,
		);
		expect(occurrences(prodMemory, plaintext)).toBe(0);
		const opened = await open(
			bob,
			devicePublicKeys(alice).encryption,
			sealed.enc,
			sealed.ciphertext,
			aad,
		);
		expect(Buffer.from(opened).equals(Buffer.from(plaintext))).toBe(true);
		expect(occurrences(prodMemory, plaintext)).toBe(0);
		expect(sign(alice, plaintext).length).toBe(64);
		expect(occurrences(prodMemory, plaintext)).toBe(0);

		// Deterministic seal in the test module: the ephemeral input is gone too.
		const ikmE = random(32);
		unsafeSealWithIkmE(
			alice,
			devicePublicKeys(bob).encryption,
			plaintext,
			aad,
			random(10),
			ikmE,
		);
		expect(occurrences(testingMemory, ikmE)).toBe(0);
		expect(occurrences(testingMemory, plaintext)).toBe(0);
	});

	test("disposeDeviceKeys wipes the handle's secrets at once", () => {
		const seed = random(32);
		const secret = random(32);
		const keys = unsafeDeviceKeysFromSecrets(seed, secret);
		expect(occurrences(prodMemory, seed)).toBe(1);
		expect(occurrences(prodMemory, secret)).toBe(1);
		expect(sign(keys, seed).length).toBe(64);
		disposeDeviceKeys(keys);
		expect(occurrences(prodMemory, seed)).toBe(0);
		expect(occurrences(prodMemory, secret)).toBe(0);
		expect(() => sign(keys, seed)).toThrow();
	});

	test("wrap and unwrap leave no wrapping key", () => {
		const keys = generateDeviceKeys();
		const wrappingKey = random(32);
		const wrapped = wrapDeviceKeys(keys, wrappingKey);
		expect(occurrences(prodMemory, wrappingKey)).toBe(0);
		unwrapDeviceKeys(wrapped, wrappingKey);
		expect(occurrences(prodMemory, wrappingKey)).toBe(0);
		const wrong = random(32);
		expect(() => unwrapDeviceKeys(wrapped, wrong)).toThrow();
		expect(occurrences(prodMemory, wrong)).toBe(0);
	});

	test("CPace: the scalar exists once until the session is used, the password never stays", () => {
		const password = random(24);
		const sid = random(16);
		const ci = random(5);
		const scalarA = random(32);
		scalarA[31] = (scalarA[31] as number) & 0x0f;
		const scalarB = random(32);
		scalarB[31] = (scalarB[31] as number) & 0x0f;

		const a = unsafeCpaceInitiatorWithScalar(
			{ password, sid, ci, ad: random(9) },
			scalarA,
		);
		expect(occurrences(testingMemory, scalarA)).toBe(1);
		expect(occurrences(testingMemory, password)).toBe(0);

		const b = unsafeCpaceResponderWithScalar(
			{ password, sid, ci, ad: random(9) },
			a.message,
			scalarB,
		);
		// The responder keeps no scalar at all.
		expect(occurrences(testingMemory, scalarB)).toBe(0);
		expect(occurrences(testingMemory, password)).toBe(0);

		const r = a.receive(b.message, b.confirmationTag);
		expect(r.ok).toBe(true);
		expect(occurrences(testingMemory, scalarA)).toBe(0);
		if (!r.ok) return;
		// Before verify, the expected Ta is held once by the responder session.
		expect(occurrences(testingMemory, r.confirmationTag)).toBe(1);
		expect(b.verify(r.confirmationTag).ok).toBe(true);
		expect(occurrences(testingMemory, r.confirmationTag)).toBe(0);

		// A failed run consumes and wipes the scalar as well.
		const scalarC = random(32);
		scalarC[31] = (scalarC[31] as number) & 0x0f;
		const c = unsafeCpaceInitiatorWithScalar(
			{ password, sid, ci, ad: random(9) },
			scalarC,
		);
		expect(occurrences(testingMemory, scalarC)).toBe(1);
		expect(c.receive(new Uint8Array(3), new Uint8Array(64)).ok).toBe(false);
		expect(occurrences(testingMemory, scalarC)).toBe(0);
	});

	test("CPace in the production module leaves no password", () => {
		const digits = String(1000 + (random(1)[0] as number)).padStart(4, "0");
		const password = connectSecretToPassword(digits);
		// A 4-byte pattern is too short to search for; use a long password.
		const long = random(32);
		const params = { password: long, sid: random(16), ci: random(4) };
		const a = cpaceInitiator({ ...params, ad: random(3) });
		const b = cpaceResponder({ ...params, ad: random(3) }, a.message);
		expect(occurrences(prodMemory, long)).toBe(0);
		const r = a.receive(b.message, b.confirmationTag);
		expect(r.ok).toBe(true);
		expect(occurrences(prodMemory, long)).toBe(0);
		expect(password.length).toBe(4);
	});
});
