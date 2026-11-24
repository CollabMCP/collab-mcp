// One suite for the public API of the encryption core, run against both
// implementations (see conformance.test.ts). It restates the public-level tests
// of packages/crypto/src and the normative vectors of spec/test-vectors, using
// only the package entry point and the test-only `./testing` subpath.

import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import type {
	CpaceErrorCode,
	CpaceErrorLike,
	CpaceInitiatorResult,
	CpaceParams,
	CryptoErrorCode,
	CryptoErrorLike,
	Implementation,
} from "./api.ts";
import {
	concat,
	GROUP_ORDER_LE,
	h,
	LOW_ORDER_U,
	lvCat,
	prependLen,
	SPECIAL_EDWARDS,
	sequence,
	toHex,
	utf8,
	vectors,
} from "./util.ts";

// Local known answers for the confirmation tags of the CPace B.3 run, NOT from
// the draft (same values as packages/crypto/crate/src/test_util.rs).
const KAT_TA =
	"30478d28d83ae3b214295e91f4a3eb62999a8ed94575075db4a7d3bc3e4d26f16c51adba12dc7771372637a46b5134e0937cddd7d820bfdd83be335e339eb57a";
const KAT_TB =
	"e927a7da291676f8878caae9cb70407d2f14117e6f9ff9adcfda797c4bcf2bd2fefd2ca3f2ddcce81b7386996c895b2f359010cc92069d5ff4ad49a977de79a6";

const EXPORTS = [
	"CONFIRMATION_TAG_LENGTH",
	"CONNECT_SECRET_DIGITS",
	"CPACE_DRAFT",
	"CPACE_LIMITS",
	"CPACE_SUITE",
	"CpaceError",
	"CryptoError",
	"DEVICE_ID_PREFIX",
	"HPKE_AEAD_ID",
	"HPKE_INFO",
	"HPKE_KDF_ID",
	"HPKE_KEM_ID",
	"WRAPPED_LENGTH",
	"WRAPPING_KEY_LENGTH",
	"connectSecretToPassword",
	"constantTimeEqual",
	"cpaceInitiator",
	"cpaceResponder",
	"deviceIdFromSigningKey",
	"devicePublicKeys",
	"disposeDeviceKeys",
	"generateDeviceKeys",
	"open",
	"packageName",
	"randomBytes",
	"seal",
	"sign",
	"unwrapDeviceKeys",
	"verify",
	"wrapDeviceKeys",
];

export function defineConformanceSuite<K>(impl: Implementation<K>): void {
	const { api, testing, extra } = impl;
	const {
		CryptoError,
		CpaceError,
		generateDeviceKeys,
		devicePublicKeys,
		deviceIdFromSigningKey,
		sign,
		verify,
		seal,
		open,
		wrapDeviceKeys,
		unwrapDeviceKeys,
		randomBytes,
		constantTimeEqual,
		connectSecretToPassword,
		cpaceInitiator,
		cpaceResponder,
		CPACE_LIMITS,
	} = api;

	function expectCode(fn: () => unknown, code: CryptoErrorCode): void {
		let caught: unknown;
		try {
			fn();
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(CryptoError);
		expect((caught as CryptoErrorLike).code).toBe(code);
		expect((caught as CryptoErrorLike).name).toBe("CryptoError");
	}

	async function expectRejection(
		p: Promise<unknown>,
		code: CryptoErrorCode,
	): Promise<void> {
		let caught: unknown;
		try {
			await p;
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(CryptoError);
		expect((caught as CryptoErrorLike).code).toBe(code);
	}

	function expectCpaceError(fn: () => unknown, code: CpaceErrorCode): void {
		let caught: unknown;
		try {
			fn();
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(CpaceError);
		expect((caught as CpaceErrorLike).code).toBe(code);
		expect((caught as CpaceErrorLike).name).toBe("CpaceError");
	}

	function expectFailure(r: CpaceInitiatorResult, code: CpaceErrorCode): void {
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.error).toBeInstanceOf(CpaceError);
		expect(r.error.code).toBe(code);
		expect(Object.keys(r)).toEqual(["ok", "error"]);
	}

	describe(`${impl.name}: exports`, () => {
		test("the entry point exports exactly the public API", () => {
			expect(Object.keys(api).sort()).toEqual([...EXPORTS].sort());
		});

		test("constants", () => {
			expect(api.DEVICE_ID_PREFIX).toBe("collab-mcp/v1/device-id");
			expect(api.HPKE_INFO).toBe("collab-mcp/v1/hpke-auth/message");
			expect([api.HPKE_KEM_ID, api.HPKE_KDF_ID, api.HPKE_AEAD_ID]).toEqual([
				0x0020, 0x0001, 0x0003,
			]);
			expect(api.WRAPPED_LENGTH).toBe(105);
			expect(api.WRAPPING_KEY_LENGTH).toBe(32);
			expect(api.CONFIRMATION_TAG_LENGTH).toBe(64);
			expect(api.CONNECT_SECRET_DIGITS).toBe(4);
			expect(api.CPACE_SUITE).toBe("CPACE-RISTR255-SHA512");
			expect(api.CPACE_DRAFT).toBe("draft-irtf-cfrg-cpace-21");
			expect(CPACE_LIMITS).toEqual({
				minSidLength: 16,
				maxSidLength: 1024,
				maxCiLength: 4096,
				minAdLength: 1,
				maxAdLength: 4096,
				maxPasswordLength: 1024,
			});
			expect(Object.isFrozen(CPACE_LIMITS)).toBe(true);
		});

		test("error classes", () => {
			const e = new CryptoError("open_failed", "m");
			expect(e).toBeInstanceOf(Error);
			expect([e.name, e.code, e.message]).toEqual([
				"CryptoError",
				"open_failed",
				"m",
			]);
			const c = new CpaceError("REFLECTION", "m");
			expect(c).toBeInstanceOf(Error);
			expect([c.name, c.code, c.message]).toEqual([
				"CpaceError",
				"REFLECTION",
				"m",
			]);
		});
	});

	describe(`${impl.name}: device keys`, () => {
		test("generate gives 32-byte public keys and distinct identities", () => {
			const a = generateDeviceKeys();
			const b = generateDeviceKeys();
			const pa = devicePublicKeys(a);
			expect(pa.signing).toBeInstanceOf(Uint8Array);
			expect(pa.signing.length).toBe(32);
			expect(pa.encryption.length).toBe(32);
			expect(toHex(pa.signing)).not.toBe(toHex(devicePublicKeys(b).signing));
			expect(toHex(pa.encryption)).not.toBe(
				toHex(devicePublicKeys(b).encryption),
			);
			expect(Object.keys(pa).sort()).toEqual(["encryption", "signing"]);
		});

		test("devicePublicKeys returns copies", () => {
			const k = generateDeviceKeys();
			const p1 = devicePublicKeys(k);
			p1.signing.fill(0);
			p1.encryption.fill(0);
			expect(toHex(devicePublicKeys(k).signing)).not.toBe(toHex(p1.signing));
			expect(toHex(devicePublicKeys(k).encryption)).not.toBe(
				toHex(p1.encryption),
			);
		});

		test("handles cannot be constructed from outside", () => {
			const k = generateDeviceKeys();
			const Ctor = (
				k as unknown as { constructor: new (...a: unknown[]) => unknown }
			).constructor;
			expect(
				() => new Ctor(Symbol("x"), new Uint8Array(32), new Uint8Array(32)),
			).toThrow();
			expect(() => new Ctor()).toThrow();
		});

		test("forged objects are rejected", () => {
			for (const forged of [{}, null, undefined, "keys", 1, []]) {
				expectCode(() => sign(forged as K, new Uint8Array(1)), "invalid_input");
				expectCode(() => devicePublicKeys(forged as K), "invalid_input");
				expectCode(
					() => wrapDeviceKeys(forged as K, new Uint8Array(32)),
					"invalid_input",
				);
			}
		});

		test("sign/verify round trip", () => {
			const k = generateDeviceKeys();
			const pk = devicePublicKeys(k).signing;
			const msg = utf8("hello");
			const sig = sign(k, msg);
			expect(sig).toBeInstanceOf(Uint8Array);
			expect(sig.length).toBe(64);
			expect(verify(pk, msg, sig)).toBe(true);
			expect(verify(pk, utf8("hellp"), sig)).toBe(false);
			// Deterministic (RFC 8032).
			expect(toHex(sign(k, msg))).toBe(toHex(sig));
			expect(verify(pk, new Uint8Array(0), sign(k, new Uint8Array(0)))).toBe(
				true,
			);
		});
	});

	describe(`${impl.name}: disposeDeviceKeys`, () => {
		test("a disposed handle cannot use its private keys any more", async () => {
			const k = generateDeviceKeys();
			const other = generateDeviceKeys();
			const pub = devicePublicKeys(k);
			const otherPub = devicePublicKeys(other);
			const msg = utf8("m");
			const sealedToK = await seal(other, pub.encryption, msg, msg);
			expect(api.disposeDeviceKeys(k)).toBeUndefined();

			expectCode(() => sign(k, msg), "invalid_input");
			expectCode(() => wrapDeviceKeys(k, sequence(1, 32)), "invalid_input");
			await expectRejection(
				seal(k, otherPub.encryption, msg, msg),
				"invalid_input",
			);
			await expectRejection(
				open(k, otherPub.encryption, sealedToK.enc, sealedToK.ciphertext, msg),
				"invalid_input",
			);
			expectCode(
				() =>
					testing.unsafeWrapDeviceKeysWithNonce(
						k,
						sequence(1, 32),
						sequence(1, 24),
					),
				"invalid_input",
			);
			// Public data and the string forms stay available.
			expect(devicePublicKeys(k)).toEqual(pub);
			expect(JSON.parse(JSON.stringify(k))).toEqual({
				type: "DeviceKeys",
				deviceId: deviceIdFromSigningKey(pub.signing),
			});
			expect(String(k)).toBe(
				`[DeviceKeys ${deviceIdFromSigningKey(pub.signing)}]`,
			);
			// Other handles are unaffected, and disposing again is harmless.
			expect(verify(otherPub.signing, msg, sign(other, msg))).toBe(true);
			api.disposeDeviceKeys(k);
			expectCode(() => sign(k, msg), "invalid_input");
		});

		test("a wrapped copy made before disposal still unwraps", () => {
			const k = generateDeviceKeys();
			const pub = devicePublicKeys(k);
			const wk = sequence(9, 32);
			const wrapped = wrapDeviceKeys(k, wk);
			api.disposeDeviceKeys(k);
			const again = unwrapDeviceKeys(wrapped, wk);
			expect(devicePublicKeys(again)).toEqual(pub);
			expect(verify(pub.signing, utf8("m"), sign(again, utf8("m")))).toBe(true);
		});

		test("only handles can be disposed", () => {
			for (const forged of [{}, null, undefined, "keys", 1, []]) {
				expectCode(() => api.disposeDeviceKeys(forged as K), "invalid_input");
			}
		});
	});

	describe(`${impl.name}: handles leak no secret bytes`, () => {
		const seed = sequence(0x11, 32);
		const secret = sequence(0x91, 32);
		const k = testing.unsafeDeviceKeysFromSecrets(seed, secret);
		const secretHexes = [toHex(seed), toHex(secret)];

		function assertNoSecret(text: string): void {
			const lower = text.toLowerCase();
			for (const hex of secretHexes) expect(lower).not.toContain(hex);
			// Also check for decimal byte listings, as printed for Uint8Array.
			expect(text).not.toContain(Array.from(seed).join(", "));
			expect(text).not.toContain(Array.from(secret).join(", "));
			expect(text).not.toContain(Array.from(seed).join(","));
			expect(text).not.toContain(Array.from(secret).join(","));
		}

		test("JSON.stringify", () => {
			const json = JSON.stringify(k);
			assertNoSecret(json);
			expect(JSON.parse(json)).toEqual({
				type: "DeviceKeys",
				deviceId: deviceIdFromSigningKey(devicePublicKeys(k).signing),
			});
			assertNoSecret(JSON.stringify({ nested: [k] }));
		});

		test("util.inspect, String and template literals", () => {
			assertNoSecret(inspect(k, { showHidden: true, depth: 10 }));
			assertNoSecret(inspect({ k }, { showHidden: true, depth: 10 }));
			assertNoSecret(String(k));
			assertNoSecret(`${k}`);
			assertNoSecret(Bun.inspect(k));
			expect(String(k)).toBe(
				`[DeviceKeys ${deviceIdFromSigningKey(devicePublicKeys(k).signing)}]`,
			);
			expect(inspect(k)).toBe(String(k));
		});

		test("own keys, property names, symbols and descriptors", () => {
			const o = k as object;
			expect(Object.keys(o)).toEqual([]);
			expect(Object.getOwnPropertyNames(o)).toEqual([]);
			expect(Object.getOwnPropertySymbols(o)).toEqual([]);
			expect(Object.entries(o)).toEqual([]);
			expect(Reflect.ownKeys(o)).toEqual([]);
			const proto = Object.getPrototypeOf(o) as object;
			for (const name of Reflect.ownKeys(proto)) {
				const d = Object.getOwnPropertyDescriptor(proto, name);
				expect(d?.get).toBeUndefined();
			}
			expect(Object.isFrozen(o)).toBe(true);
		});

		test("structuredClone and spread copy nothing", () => {
			const clone = structuredClone(k) as unknown;
			assertNoSecret(JSON.stringify(clone) ?? "");
			expect({ ...(k as object) }).toEqual({});
			// A clone is not a usable handle.
			expectCode(() => sign(clone as K, new Uint8Array(1)), "invalid_input");
		});

		test("the testing subpath has the fixed-randomness helpers, the entry point has none", () => {
			for (const name of [
				"unsafeDeviceKeysFromSecrets",
				"unsafeWrapDeviceKeysWithNonce",
				"unsafeSealWithIkmE",
			]) {
				expect(
					typeof (testing as unknown as Record<string, unknown>)[name],
				).toBe("function");
			}
			expect(Object.keys(api).filter((n) => /unsafe/i.test(n))).toEqual([]);
		});
	});

	describe(`${impl.name}: deviceIdFromSigningKey`, () => {
		test("deterministic, 22 base64url chars", () => {
			const pk = devicePublicKeys(generateDeviceKeys()).signing;
			const id = deviceIdFromSigningKey(pk);
			expect(id).toBe(deviceIdFromSigningKey(pk));
			expect(id).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
			expect(id).not.toBe(
				deviceIdFromSigningKey(devicePublicKeys(generateDeviceKeys()).signing),
			);
		});

		test("rejects wrong length and wrong type", () => {
			for (const n of [0, 31, 33, 64]) {
				expectCode(
					() => deviceIdFromSigningKey(new Uint8Array(n)),
					"invalid_input",
				);
			}
			for (const bad of [
				"x".repeat(32),
				null,
				undefined,
				new Array(32).fill(0),
			]) {
				expectCode(
					() => deviceIdFromSigningKey(bad as unknown as Uint8Array),
					"invalid_input",
				);
			}
		});
	});

	describe(`${impl.name}: wrap/unwrap`, () => {
		const wk = sequence(0x50, 32);

		test("round trip preserves both keys", async () => {
			const k = generateDeviceKeys();
			const wrapped = wrapDeviceKeys(k, wk);
			expect(wrapped).toBeInstanceOf(Uint8Array);
			expect(wrapped.length).toBe(api.WRAPPED_LENGTH);
			expect(wrapped.length).toBe(105);
			expect(wrapped[0]).toBe(1);
			const k2 = unwrapDeviceKeys(wrapped, wk);
			expect(devicePublicKeys(k2)).toEqual(devicePublicKeys(k));
			const msg = new Uint8Array([9]);
			expect(toHex(sign(k2, msg))).toBe(toHex(sign(k, msg)));
			const other = generateDeviceKeys();
			const sealed = await seal(
				other,
				devicePublicKeys(k).encryption,
				msg,
				msg,
			);
			const pt = await open(
				k2,
				devicePublicKeys(other).encryption,
				sealed.enc,
				sealed.ciphertext,
				msg,
			);
			expect(toHex(pt)).toBe("09");
		});

		test("random nonce: wrapping twice differs", () => {
			const k = generateDeviceKeys();
			expect(toHex(wrapDeviceKeys(k, wk))).not.toBe(
				toHex(wrapDeviceKeys(k, wk)),
			);
		});

		test("wrong key fails", () => {
			const wrapped = wrapDeviceKeys(generateDeviceKeys(), wk);
			expectCode(
				() => unwrapDeviceKeys(wrapped, sequence(0x51, 32)),
				"unwrap_failed",
			);
		});

		test("any flipped bit fails", () => {
			const wrapped = wrapDeviceKeys(generateDeviceKeys(), wk);
			for (let i = 0; i < wrapped.length; i++) {
				for (const bit of [0x01, 0x80]) {
					const bad = wrapped.slice();
					bad[i] = (bad[i] as number) ^ bit;
					expectCode(
						() => unwrapDeviceKeys(bad, wk),
						i === 0 ? "unsupported_version" : "unwrap_failed",
					);
				}
			}
		});

		test("bad version, truncation, extension, empty", () => {
			const wrapped = wrapDeviceKeys(generateDeviceKeys(), wk);
			for (const version of [0, 2, 0xff]) {
				const bad = wrapped.slice();
				bad[0] = version;
				expectCode(() => unwrapDeviceKeys(bad, wk), "unsupported_version");
				// The version is checked before the length.
				expectCode(
					() => unwrapDeviceKeys(Uint8Array.of(version), wk),
					"unsupported_version",
				);
			}
			expectCode(
				() => unwrapDeviceKeys(wrapped.subarray(0, 104), wk),
				"unwrap_failed",
			);
			expectCode(
				() => unwrapDeviceKeys(wrapped.subarray(0, 1), wk),
				"unwrap_failed",
			);
			expectCode(
				() => unwrapDeviceKeys(concat(wrapped, Uint8Array.of(0)), wk),
				"unwrap_failed",
			);
			expectCode(
				() => unwrapDeviceKeys(new Uint8Array(0), wk),
				"unwrap_failed",
			);
		});

		test("wrapping key must be 32 bytes, checked first", () => {
			const k = generateDeviceKeys();
			const wrapped = wrapDeviceKeys(k, wk);
			for (const n of [0, 16, 31, 33, 64]) {
				expectCode(() => wrapDeviceKeys(k, new Uint8Array(n)), "invalid_input");
				expectCode(
					() => unwrapDeviceKeys(wrapped, new Uint8Array(n)),
					"invalid_input",
				);
				expectCode(
					() => unwrapDeviceKeys(new Uint8Array(0), new Uint8Array(n)),
					"invalid_input",
				);
				expectCode(
					() => unwrapDeviceKeys(Uint8Array.of(2), new Uint8Array(n)),
					"invalid_input",
				);
			}
			expectCode(
				() => unwrapDeviceKeys("x" as unknown as Uint8Array, wk),
				"invalid_input",
			);
			expectCode(
				() => wrapDeviceKeys(k, "x".repeat(32) as unknown as Uint8Array),
				"invalid_input",
			);
		});

		test("a view into a larger buffer is handled by its own bounds", () => {
			const k = generateDeviceKeys();
			const wrapped = wrapDeviceKeys(k, wk);
			const padded = concat(Uint8Array.of(7, 7), wrapped, Uint8Array.of(7));
			const view = padded.subarray(2, 2 + wrapped.length);
			expect(devicePublicKeys(unwrapDeviceKeys(view, wk))).toEqual(
				devicePublicKeys(k),
			);
			const keyHolder = concat(Uint8Array.of(9), wk, Uint8Array.of(9));
			expect(
				devicePublicKeys(unwrapDeviceKeys(wrapped, keyHolder.subarray(1, 33))),
			).toEqual(devicePublicKeys(k));
		});
	});

	describe(`${impl.name}: spec/test-vectors/crypto.json`, () => {
		const v = vectors("crypto.json");
		const keys = (
			v.deviceKeys as { signingSeed: string; encryptionSecret: string }[]
		).map((k) =>
			testing.unsafeDeviceKeysFromSecrets(
				h(k.signingSeed),
				h(k.encryptionSecret),
			),
		);
		const alice = keys[0] as K;
		const bob = keys[1] as K;

		test("device keys and device IDs", () => {
			for (const [i, k] of v.deviceKeys.entries()) {
				const pub = devicePublicKeys(keys[i] as K);
				expect(toHex(pub.signing)).toBe(k.signingPublicKey);
				expect(toHex(pub.encryption)).toBe(k.encryptionPublicKey);
			}
			expect(v.deviceId.prefix).toBe(api.DEVICE_ID_PREFIX);
			expect(v.deviceId.prefixHex).toBe(toHex(utf8(api.DEVICE_ID_PREFIX)));
			expect(v.deviceId.cases.length).toBe(3);
			for (const c of v.deviceId.cases) {
				expect(deviceIdFromSigningKey(h(c.signingPublicKey))).toBe(c.deviceId);
			}
		});

		test("signature", () => {
			const sig = sign(alice, h(v.signature.message));
			expect(toHex(sig)).toBe(v.signature.signature);
			expect(
				verify(devicePublicKeys(alice).signing, h(v.signature.message), sig),
			).toBe(true);
		});

		test("wrapped device keys", () => {
			const w = v.wrappedDeviceKeys;
			expect(
				toHex(
					testing.unsafeWrapDeviceKeysWithNonce(
						alice,
						h(w.wrappingKey),
						h(w.nonce),
					),
				),
			).toBe(w.wrapped);
			const k = unwrapDeviceKeys(h(w.wrapped), h(w.wrappingKey));
			expect(devicePublicKeys(k)).toEqual(devicePublicKeys(alice));
			expect(toHex(sign(k, h(v.signature.message)))).toBe(
				v.signature.signature,
			);
			// The wrapping key is not used directly as the AEAD key, and the listed
			// derived key is not a wrapping key.
			expectCode(
				() => unwrapDeviceKeys(h(w.wrapped), h(w.aeadKey)),
				"unwrap_failed",
			);
		});

		test("HPKE Auth seal", async () => {
			const s = v.hpkeAuthSeal;
			expect(s.info).toBe(toHex(utf8(api.HPKE_INFO)));
			expect([s.mode, s.kemId, s.kdfId, s.aeadId]).toEqual([
				2,
				api.HPKE_KEM_ID,
				api.HPKE_KDF_ID,
				api.HPKE_AEAD_ID,
			]);
			const sealed = testing.unsafeSealWithIkmE(
				alice,
				devicePublicKeys(bob).encryption,
				h(s.plaintext),
				h(s.aad),
				h(s.info),
				h(s.ikmE),
			);
			expect(toHex(sealed.enc)).toBe(s.enc);
			expect(toHex(sealed.ciphertext)).toBe(s.ciphertext);
			const opened = await open(
				bob,
				devicePublicKeys(alice).encryption,
				h(s.enc),
				h(s.ciphertext),
				h(s.aad),
			);
			expect(toHex(opened)).toBe(s.plaintext);
		});
	});

	describe(`${impl.name}: Ed25519 (RFC 8032 7.1)`, () => {
		const ed = vectors("rfc8032-ed25519.json");

		test("TEST 1-3", () => {
			expect(ed.vectors.length).toBe(3);
			for (const c of ed.vectors) {
				const k = testing.unsafeDeviceKeysFromSecrets(
					h(c.secretKey),
					sequence(1, 32),
				);
				expect(toHex(devicePublicKeys(k).signing)).toBe(c.publicKey);
				const sig = sign(k, h(c.message));
				expect(toHex(sig)).toBe(c.signature);
				expect(verify(h(c.publicKey), h(c.message), sig)).toBe(true);
			}
		});

		test("verify rejects modified message, signature and key", () => {
			const c = ed.vectors[2];
			const pk = h(c.publicKey);
			const msg = h(c.message);
			const sig = h(c.signature);
			expect(verify(pk, msg, sig)).toBe(true);
			expect(verify(pk, concat(msg, Uint8Array.of(0)), sig)).toBe(false);
			for (let i = 0; i < 64; i++) {
				const bad = sig.slice();
				bad[i] = (bad[i] as number) ^ 0x01;
				expect(verify(pk, msg, bad)).toBe(false);
			}
			for (let i = 0; i < 32; i++) {
				const bad = pk.slice();
				bad[i] = (bad[i] as number) ^ 0x01;
				expect(verify(bad, msg, sig)).toBe(false);
			}
			expect(verify(h(ed.vectors[0].publicKey), msg, sig)).toBe(false);
		});

		test("verify returns false for wrong lengths", () => {
			const c = ed.vectors[0];
			const pk = h(c.publicKey);
			const sig = h(c.signature);
			const msg = new Uint8Array(0);
			expect(verify(pk.subarray(0, 31), msg, sig)).toBe(false);
			expect(verify(concat(pk, Uint8Array.of(0)), msg, sig)).toBe(false);
			expect(verify(new Uint8Array(0), msg, sig)).toBe(false);
			expect(verify(pk, msg, sig.subarray(0, 63))).toBe(false);
			expect(verify(pk, msg, concat(sig, Uint8Array.of(0)))).toBe(false);
			expect(verify(pk, msg, new Uint8Array(0))).toBe(false);
		});

		test("verify is strict: rejects non-canonical S (S + L)", () => {
			const c = ed.vectors[0];
			const pk = h(c.publicKey);
			const sig = h(c.signature);
			const s = sig.slice(32);
			let carry = 0;
			for (let i = 0; i < 32; i++) {
				const sum = (s[i] as number) + (GROUP_ORDER_LE[i] as number) + carry;
				s[i] = sum & 0xff;
				carry = sum >> 8;
			}
			expect(carry).toBe(0);
			const malleated = concat(sig.subarray(0, 32), s);
			expect(verify(pk, new Uint8Array(0), sig)).toBe(true);
			expect(verify(pk, new Uint8Array(0), malleated)).toBe(false);
			expect(
				verify(
					pk,
					new Uint8Array(0),
					concat(sig.subarray(0, 32), GROUP_ORDER_LE),
				),
			).toBe(false);
		});

		test("verify rejects small-order and non-canonical public keys", () => {
			// R = identity and S = 0: valid for any message under a permissive
			// verifier when A has small order.
			const forged = new Uint8Array(64);
			forged[0] = 1;
			for (const key of SPECIAL_EDWARDS) {
				expect(verify(h(key), new Uint8Array(0), forged)).toBe(false);
				expect(verify(h(key), utf8("m"), forged)).toBe(false);
			}
		});

		test("verify throws CryptoError only for non-Uint8Array input", () => {
			const u = new Uint8Array(0);
			const bad = "x" as unknown as Uint8Array;
			expectCode(() => verify(bad, u, new Uint8Array(64)), "invalid_input");
			expectCode(
				() => verify(new Uint8Array(32), bad, new Uint8Array(64)),
				"invalid_input",
			);
			expectCode(() => verify(new Uint8Array(32), u, bad), "invalid_input");
			expectCode(
				() => sign(generateDeviceKeys(), "m" as unknown as Uint8Array),
				"invalid_input",
			);
		});
	});

	describe(`${impl.name}: Ed25519 edge cases (spec/test-vectors/ed25519-edge-cases.json)`, () => {
		const { cases } = vectors("ed25519-edge-cases.json") as {
			cases: {
				id: number;
				source: string;
				publicKey: string;
				message: string;
				signature: string;
				valid: boolean;
				reason: string;
			}[];
		};

		for (const c of cases) {
			test(`case ${c.id} (${c.source}): ${c.valid ? "accept" : "reject"}, ${c.reason}`, () => {
				expect(verify(h(c.publicKey), h(c.message), h(c.signature))).toBe(
					c.valid,
				);
			});
		}

		test("covers every rule of spec section 3.1", () => {
			expect(cases.length).toBe(15);
			const reasons = new Set(cases.map((c) => c.reason));
			for (const reason of [
				"small-order A",
				"small-order R is accepted",
				"cofactored equation holds",
				"S >= L",
				"non-canonical R",
				"non-canonical A",
			]) {
				expect(reasons.has(reason)).toBe(true);
			}
		});
	});

	describe(`${impl.name}: X25519 (RFC 7748)`, () => {
		test("device public key derivation (section 6.1)", () => {
			const { diffieHellman: dh } = vectors("rfc7748-x25519.json");
			const a = testing.unsafeDeviceKeysFromSecrets(
				sequence(0, 32),
				h(dh.alicePrivate),
			);
			const b = testing.unsafeDeviceKeysFromSecrets(
				sequence(0, 32),
				h(dh.bobPrivate),
			);
			expect(toHex(devicePublicKeys(a).encryption)).toBe(dh.alicePublic);
			expect(toHex(devicePublicKeys(b).encryption)).toBe(dh.bobPublic);
		});
	});

	describe(`${impl.name}: helpers`, () => {
		test("randomBytes returns the requested length and differs", () => {
			expect(randomBytes(0).length).toBe(0);
			const a = randomBytes(32);
			const b = randomBytes(32);
			expect(a).toBeInstanceOf(Uint8Array);
			expect(a.length).toBe(32);
			expect(constantTimeEqual(a, b)).toBe(false);
			expect(randomBytes(65536).length).toBe(65536);
		});

		test("randomBytes rejects invalid lengths", () => {
			for (const n of [
				-1,
				1.5,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				2 ** 20 + 1,
				2 ** 21,
				2 ** 32,
				2 ** 32 + 16,
				"16",
				null,
				undefined,
			]) {
				expectCode(() => randomBytes(n as number), "invalid_input");
			}
		});

		test("constantTimeEqual", () => {
			expect(
				constantTimeEqual(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3)),
			).toBe(true);
			expect(
				constantTimeEqual(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 4)),
			).toBe(false);
			expect(
				constantTimeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2, 3)),
			).toBe(false);
			expect(constantTimeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(
				true,
			);
			expectCode(
				() =>
					constantTimeEqual("a" as unknown as Uint8Array, new Uint8Array(1)),
				"invalid_input",
			);
			expectCode(
				() =>
					constantTimeEqual(new Uint8Array(1), [0] as unknown as Uint8Array),
				"invalid_input",
			);
		});
	});

	describe(`${impl.name}: HPKE RFC 9180 A.2.3`, () => {
		const { vector: v } = vectors(
			"rfc9180-auth-x25519-sha256-chacha20poly1305.json",
		);
		const sender = testing.unsafeDeviceKeysFromSecrets(
			sequence(0, 32),
			h(v.skSm),
		);
		const recipient = testing.unsafeDeviceKeysFromSecrets(
			sequence(0, 32),
			h(v.skRm),
		);

		test("suite ids and key derivation match", () => {
			expect([v.mode, v.kem_id, v.kdf_id, v.aead_id]).toEqual([
				2,
				api.HPKE_KEM_ID,
				api.HPKE_KDF_ID,
				api.HPKE_AEAD_ID,
			]);
			expect(toHex(devicePublicKeys(sender).encryption)).toBe(v.pkSm);
			expect(toHex(devicePublicKeys(recipient).encryption)).toBe(v.pkRm);
		});

		test("single-shot seal (sequence 0) reproduces enc and ct", () => {
			const e0 = v.encryptions[0];
			expect(e0.nonce).toBe(v.base_nonce);
			const sealed = testing.unsafeSealWithIkmE(
				sender,
				h(v.pkRm),
				h(e0.pt),
				h(e0.aad),
				h(v.info),
				h(v.ikmE),
			);
			expect(toHex(sealed.enc)).toBe(v.enc);
			expect(toHex(sealed.ciphertext)).toBe(e0.ct);
		});

		if (extra) {
			test("single-shot open (sequence 0)", () => {
				const e0 = v.encryptions[0];
				const pt = extra.unsafeOpenWithInfo(
					recipient,
					h(v.pkSm),
					h(v.enc),
					h(e0.ct),
					h(e0.aad),
					h(v.info),
				);
				expect(toHex(pt)).toBe(e0.pt);
				// The second encryption uses sequence number 1: not a single-shot
				// ciphertext, so it must not open.
				const e1 = v.encryptions[1];
				expectCode(
					() =>
						extra.unsafeOpenWithInfo(
							recipient,
							h(v.pkSm),
							h(v.enc),
							h(e1.ct),
							h(e1.aad),
							h(v.info),
						),
					"open_failed",
				);
			});
		}
	});

	describe(`${impl.name}: seal/open`, () => {
		const alice = generateDeviceKeys();
		const bob = generateDeviceKeys();
		const eve = generateDeviceKeys();
		const aPub = devicePublicKeys(alice);
		const bPub = devicePublicKeys(bob);
		const ePub = devicePublicKeys(eve);
		const plaintext = utf8("secret message");
		const aad = utf8("header");

		test("round trip", async () => {
			const p = seal(alice, bPub.encryption, plaintext, aad);
			expect(p).toBeInstanceOf(Promise);
			const sealed = await p;
			expect(Object.keys(sealed).sort()).toEqual(["ciphertext", "enc"]);
			expect(sealed.enc.length).toBe(32);
			expect(sealed.ciphertext.length).toBe(plaintext.length + 16);
			const opened = await open(
				bob,
				aPub.encryption,
				sealed.enc,
				sealed.ciphertext,
				aad,
			);
			expect(opened).toBeInstanceOf(Uint8Array);
			expect(toHex(opened)).toBe(toHex(plaintext));
		});

		test("empty plaintext and aad, large plaintext", async () => {
			const empty = new Uint8Array(0);
			const sealed = await seal(alice, bPub.encryption, empty, empty);
			expect(sealed.ciphertext.length).toBe(16);
			const opened = await open(
				bob,
				aPub.encryption,
				sealed.enc,
				sealed.ciphertext,
				empty,
			);
			expect(opened.length).toBe(0);
			const large = sequence(3, 70_000);
			const sealedLarge = await seal(alice, bPub.encryption, large, aad);
			expect(
				toHex(
					await open(
						bob,
						aPub.encryption,
						sealedLarge.enc,
						sealedLarge.ciphertext,
						aad,
					),
				),
			).toBe(toHex(large));
		});

		test("fresh ephemeral key per seal", async () => {
			const s1 = await seal(alice, bPub.encryption, plaintext, aad);
			const s2 = await seal(alice, bPub.encryption, plaintext, aad);
			expect(toHex(s1.enc)).not.toBe(toHex(s2.enc));
			expect(toHex(s1.ciphertext)).not.toBe(toHex(s2.ciphertext));
		});

		test("the caller's buffers are not modified", async () => {
			const pt = plaintext.slice();
			const ad = aad.slice();
			const pk = bPub.encryption.slice();
			const sealed = await seal(alice, pk, pt, ad);
			expect(toHex(pt)).toBe(toHex(plaintext));
			expect(toHex(ad)).toBe(toHex(aad));
			expect(toHex(pk)).toBe(toHex(bPub.encryption));
			const enc = sealed.enc.slice();
			const ct = sealed.ciphertext.slice();
			await open(bob, aPub.encryption, enc, ct, ad);
			expect(toHex(enc)).toBe(toHex(sealed.enc));
			expect(toHex(ct)).toBe(toHex(sealed.ciphertext));
		});

		test("fails on wrong sender key", async () => {
			const s = await seal(alice, bPub.encryption, plaintext, aad);
			await expectRejection(
				open(bob, ePub.encryption, s.enc, s.ciphertext, aad),
				"open_failed",
			);
		});

		test("fails on wrong recipient", async () => {
			const s = await seal(alice, bPub.encryption, plaintext, aad);
			await expectRejection(
				open(eve, aPub.encryption, s.enc, s.ciphertext, aad),
				"open_failed",
			);
		});

		test("fails on tampered ciphertext, tag or enc", async () => {
			const s = await seal(alice, bPub.encryption, plaintext, aad);
			for (let i = 0; i < s.ciphertext.length; i++) {
				const bad = s.ciphertext.slice();
				bad[i] = (bad[i] as number) ^ 0x01;
				await expectRejection(
					open(bob, aPub.encryption, s.enc, bad, aad),
					"open_failed",
				);
			}
			for (let i = 0; i < s.enc.length; i++) {
				const bad = s.enc.slice();
				bad[i] = (bad[i] as number) ^ 0x01;
				await expectRejection(
					open(bob, aPub.encryption, bad, s.ciphertext, aad),
					"open_failed",
				);
			}
		});

		test("fails on malformed lengths", async () => {
			const s = await seal(alice, bPub.encryption, plaintext, aad);
			const cases: [Uint8Array, Uint8Array][] = [
				[s.enc.subarray(0, 31), s.ciphertext],
				[concat(s.enc, Uint8Array.of(0)), s.ciphertext],
				[new Uint8Array(0), s.ciphertext],
				[s.enc, s.ciphertext.subarray(0, 15)],
				[s.enc, new Uint8Array(0)],
				[s.enc, s.ciphertext.subarray(0, s.ciphertext.length - 1)],
				[s.enc, concat(s.ciphertext, Uint8Array.of(0))],
			];
			for (const [enc, ct] of cases) {
				await expectRejection(
					open(bob, aPub.encryption, enc, ct, aad),
					"open_failed",
				);
			}
		});

		test("fails on wrong aad", async () => {
			const s = await seal(alice, bPub.encryption, plaintext, aad);
			for (const other of [
				utf8("headex"),
				new Uint8Array(0),
				concat(aad, aad),
			]) {
				await expectRejection(
					open(bob, aPub.encryption, s.enc, s.ciphertext, other),
					"open_failed",
				);
			}
		});

		test("fails on a different info string", async () => {
			const sealed = testing.unsafeSealWithIkmE(
				alice,
				bPub.encryption,
				plaintext,
				aad,
				utf8("collab-mcp/v2/hpke-auth/message"),
				sequence(7, 32),
			);
			await expectRejection(
				open(bob, aPub.encryption, sealed.enc, sealed.ciphertext, aad),
				"open_failed",
			);
			// Control: the same call with the production info opens.
			const good = testing.unsafeSealWithIkmE(
				alice,
				bPub.encryption,
				plaintext,
				aad,
				utf8(api.HPKE_INFO),
				sequence(7, 32),
			);
			expect(
				toHex(await open(bob, aPub.encryption, good.enc, good.ciphertext, aad)),
			).toBe(toHex(plaintext));
		});

		test("rejects wrong key lengths, wrong types and non-handles", async () => {
			const s = await seal(alice, bPub.encryption, plaintext, aad);
			const str = "x" as unknown as Uint8Array;
			for (const n of [0, 31, 33]) {
				await expectRejection(
					seal(alice, new Uint8Array(n), plaintext, aad),
					"invalid_input",
				);
				await expectRejection(
					open(bob, new Uint8Array(n), s.enc, s.ciphertext, aad),
					"invalid_input",
				);
				// The sender key length is checked before the enc/ciphertext lengths.
				await expectRejection(
					open(
						bob,
						new Uint8Array(n),
						new Uint8Array(0),
						new Uint8Array(0),
						aad,
					),
					"invalid_input",
				);
			}
			await expectRejection(seal(alice, str, plaintext, aad), "invalid_input");
			await expectRejection(
				seal(alice, bPub.encryption, str, aad),
				"invalid_input",
			);
			await expectRejection(
				seal(alice, bPub.encryption, plaintext, str),
				"invalid_input",
			);
			await expectRejection(
				seal({} as K, bPub.encryption, plaintext, aad),
				"invalid_input",
			);
			await expectRejection(
				open(bob, str, s.enc, s.ciphertext, aad),
				"invalid_input",
			);
			await expectRejection(
				open(bob, aPub.encryption, str, s.ciphertext, aad),
				"invalid_input",
			);
			await expectRejection(
				open(bob, aPub.encryption, s.enc, str, aad),
				"invalid_input",
			);
			await expectRejection(
				open(bob, aPub.encryption, s.enc, s.ciphertext, str),
				"invalid_input",
			);
			await expectRejection(
				open({} as K, aPub.encryption, s.enc, s.ciphertext, aad),
				"invalid_input",
			);
			// Malformed lengths are open_failed even with a forged handle.
			await expectRejection(
				open({} as K, aPub.encryption, new Uint8Array(31), s.ciphertext, aad),
				"open_failed",
			);
		});

		test("errors are rejections, never synchronous throws", () => {
			const bad = "x" as unknown as Uint8Array;
			const p1 = seal({} as K, bad, bad, bad);
			const p2 = open({} as K, bad, bad, bad, bad);
			expect(p1).toBeInstanceOf(Promise);
			expect(p2).toBeInstanceOf(Promise);
			p1.catch(() => {});
			p2.catch(() => {});
		});
	});

	describe(`${impl.name}: low-order points fail closed`, () => {
		const alice = generateDeviceKeys();
		const bob = generateDeviceKeys();
		const aPub = devicePublicKeys(alice);
		const bPub = devicePublicKeys(bob);
		const pt = utf8("x");
		const aad = new Uint8Array(0);

		for (const u of LOW_ORDER_U) {
			const label = `${u.slice(0, 8)}..${u.slice(-2)}`;

			test(`seal to recipient key ${label}`, async () => {
				await expectRejection(seal(alice, h(u), pt, aad), "seal_failed");
			});

			test(`open with enc ${label}`, async () => {
				const { ciphertext } = await seal(alice, bPub.encryption, pt, aad);
				await expectRejection(
					open(bob, aPub.encryption, h(u), ciphertext, aad),
					"open_failed",
				);
			});

			test(`open with sender key ${label}`, async () => {
				const { enc, ciphertext } = await seal(alice, bPub.encryption, pt, aad);
				await expectRejection(
					open(bob, h(u), enc, ciphertext, aad),
					"open_failed",
				);
			});
		}
	});

	describe(`${impl.name}: CPace sessions`, () => {
		const V = vectors("cpace-ristretto255-sha512.json");

		function randomParams(
			adA = "alice-device-keys",
			adB = "bob-device-keys",
		): { a: CpaceParams; b: CpaceParams } {
			const sid = crypto.getRandomValues(new Uint8Array(32));
			const ci = utf8("bob#25|initiator:alice|responder:bob");
			const password = connectSecretToPassword("8741");
			return {
				a: { password, sid, ci, ad: utf8(adA) },
				b: { password, sid, ci, ad: utf8(adB) },
			};
		}

		if (extra) {
			test("B.3 run with fixed scalars: messages and tag known answers", () => {
				const p = V.protocol;
				const paramsA: CpaceParams = {
					password: h(p.PRS),
					sid: h(p.sid),
					ci: h(p.CI),
					ad: h(p.ADa),
				};
				const paramsB: CpaceParams = { ...paramsA, ad: h(p.ADb) };
				const a = extra.unsafeCpaceInitiatorWithScalar(paramsA, h(p.ya));
				expect(toHex(a.message)).toBe(toHex(lvCat(h(p.Ya), h(p.ADa))));
				const b = extra.unsafeCpaceResponderWithScalar(
					paramsB,
					a.message,
					h(p.yb),
				);
				expect(toHex(b.message)).toBe(toHex(lvCat(h(p.Yb), h(p.ADb))));
				expect(toHex(concat(a.message, b.message))).toBe(p.transcriptIr);
				expect(toHex(b.confirmationTag)).toBe(KAT_TB);
				const r = a.receive(b.message, b.confirmationTag);
				expect(r.ok).toBe(true);
				if (!r.ok) return;
				expect(toHex(r.confirmationTag)).toBe(KAT_TA);
				expect(toHex(r.peerAd)).toBe(p.ADb);
				expect(b.verify(r.confirmationTag)).toEqual({
					ok: true,
					peerAd: h(p.ADa),
				});
			});

			test("fixed scalars must be in [1, group order)", () => {
				const { a, b } = randomParams();
				const msgA = cpaceInitiator(a).message;
				for (const bad of [
					new Uint8Array(32),
					GROUP_ORDER_LE,
					new Uint8Array(32).fill(0xff),
					new Uint8Array(31).fill(1),
					new Uint8Array(33).fill(1),
				]) {
					expectCpaceError(
						() => extra.unsafeCpaceInitiatorWithScalar(a, bad),
						"INVALID_PARAMS",
					);
					expectCpaceError(
						() => extra.unsafeCpaceResponderWithScalar(b, msgA, bad),
						"INVALID_PARAMS",
					);
				}
			});
		}

		test("round trip: both sides confirm and get the peer's AD", () => {
			const { a, b } = randomParams();
			const ia = cpaceInitiator(a);
			expect(ia.consumed).toBe(false);
			expect(ia.message.length).toBe(1 + 32 + 1 + a.ad.length);
			const rb = cpaceResponder(b, ia.message);
			expect(rb.consumed).toBe(false);
			expect(rb.confirmationTag.length).toBe(api.CONFIRMATION_TAG_LENGTH);
			const ra = ia.receive(rb.message, rb.confirmationTag);
			expect(ra.ok).toBe(true);
			if (!ra.ok) return;
			expect(Object.keys(ra)).toEqual(["ok", "confirmationTag", "peerAd"]);
			expect(ra.peerAd).toEqual(b.ad);
			expect(ra.confirmationTag.length).toBe(64);
			expect(ra.confirmationTag).not.toEqual(rb.confirmationTag);
			expect(rb.verify(ra.confirmationTag)).toEqual({ ok: true, peerAd: a.ad });
			expect(ia.consumed).toBe(true);
			expect(rb.consumed).toBe(true);
		});

		test("fresh scalars per run", () => {
			const { a, b } = randomParams();
			const ia = cpaceInitiator(a);
			expect(ia.message).not.toEqual(cpaceInitiator(a).message);
			expect(cpaceResponder(b, ia.message).message).not.toEqual(
				cpaceResponder(b, ia.message).message,
			);
		});

		test("caller mutations of inputs and outputs do not affect the session", () => {
			const { a, b } = randomParams();
			const sid = a.sid.slice();
			const adA = a.ad.slice();
			const mutableA = { ...a, sid: a.sid.slice(), ad: a.ad.slice() };
			const ia = cpaceInitiator(mutableA);
			mutableA.sid.fill(0);
			mutableA.ad.fill(0);
			const msgA = ia.message;
			msgA.fill(0);
			expect(ia.message).not.toEqual(msgA);
			const rb = cpaceResponder({ ...b, sid }, ia.message);
			const tb = rb.confirmationTag;
			rb.confirmationTag.fill(0);
			rb.message.fill(0);
			const ra = ia.receive(rb.message, tb);
			expect(ra.ok).toBe(true);
			if (!ra.ok) return;
			expect(rb.verify(ra.confirmationTag)).toEqual({ ok: true, peerAd: adA });
		});

		test("wrong code: the initiator rejects Tb and never releases Ta", () => {
			const { a, b } = randomParams();
			const ia = cpaceInitiator(a);
			const rb = cpaceResponder(
				{ ...b, password: connectSecretToPassword("8742") },
				ia.message,
			);
			const ra = ia.receive(rb.message, rb.confirmationTag);
			expectFailure(ra, "CONFIRMATION_FAILED");
			expect(ia.consumed).toBe(true);
			expect(rb.verify(new Uint8Array(64))).toEqual({ ok: false });
		});

		test("different sid or CI fails confirmation", () => {
			const { a, b } = randomParams();
			for (const other of [
				{ ...b, sid: crypto.getRandomValues(new Uint8Array(32)) },
				{ ...b, ci: utf8("bob#26|initiator:alice|responder:bob") },
			]) {
				const ia = cpaceInitiator(a);
				const rb = cpaceResponder(other, ia.message);
				expectFailure(
					ia.receive(rb.message, rb.confirmationTag),
					"CONFIRMATION_FAILED",
				);
			}
		});

		test("AD substitution in transit fails confirmation on both sides", () => {
			const { a, b } = randomParams();
			const ia = cpaceInitiator(a);
			const forgedA = lvCat(ia.message.slice(1, 33), utf8("mallory"));
			const rb = cpaceResponder(b, forgedA);
			const ra = ia.receive(rb.message, rb.confirmationTag);
			expectFailure(ra, "CONFIRMATION_FAILED");
			expect(rb.verify(rb.confirmationTag)).toEqual({ ok: false });

			const ia2 = cpaceInitiator(a);
			const rb2 = cpaceResponder(b, ia2.message);
			const forgedB = lvCat(rb2.message.slice(1, 33), utf8("mallory"));
			expectFailure(
				ia2.receive(forgedB, rb2.confirmationTag),
				"CONFIRMATION_FAILED",
			);
		});

		test("tampered points (deterministic, both directions)", () => {
			const { a, b } = randomParams();
			// Non-canonical encoding: high bit of the last point byte set.
			const ia = cpaceInitiator(a);
			const badA = ia.message;
			badA[32] = (badA[32] as number) | 0x80;
			expectCpaceError(() => cpaceResponder(b, badA), "INVALID_POINT");
			const rb = cpaceResponder(b, ia.message);
			const badB = rb.message;
			badB[32] = (badB[32] as number) | 0x80;
			expectFailure(ia.receive(badB, rb.confirmationTag), "INVALID_POINT");
			// Another valid point: the run completes but confirmation fails.
			const other = h(V.scalarMult.X);
			const ia2 = cpaceInitiator(a);
			const rb2 = cpaceResponder(b, lvCat(other, a.ad));
			expectFailure(
				ia2.receive(rb2.message, rb2.confirmationTag),
				"CONFIRMATION_FAILED",
			);
			const ia3 = cpaceInitiator(a);
			const rb3 = cpaceResponder(b, ia3.message);
			expectFailure(
				ia3.receive(lvCat(other, b.ad), rb3.confirmationTag),
				"CONFIRMATION_FAILED",
			);
			// The draft's invalid points (B.3.11).
			for (const y of [V.invalidPoints.Y_i1, V.invalidPoints.Y_i2]) {
				expectCpaceError(
					() => cpaceResponder(b, lvCat(h(y), utf8("ad"))),
					"INVALID_POINT",
				);
				expectFailure(
					cpaceInitiator(a).receive(
						lvCat(h(y), utf8("ad")),
						new Uint8Array(64),
					),
					"INVALID_POINT",
				);
			}
		});

		test("malformed responder input is a failure result, not an exception", () => {
			const { a } = randomParams();
			for (const [msg, tag, code] of [
				[new Uint8Array(3), new Uint8Array(64), "INVALID_MESSAGE"],
				[new Uint8Array(0), new Uint8Array(64), "INVALID_MESSAGE"],
				["x", new Uint8Array(64), "INVALID_MESSAGE"],
				[null, new Uint8Array(64), "INVALID_MESSAGE"],
				[
					lvCat(new Uint8Array(32), utf8("k")),
					new Uint8Array(64),
					"INVALID_POINT",
				],
			] as const) {
				const ia = cpaceInitiator(a);
				expectFailure(ia.receive(msg as unknown as Uint8Array, tag), code);
				expect(ia.consumed).toBe(true);
				expectFailure(
					ia.receive(msg as unknown as Uint8Array, tag),
					"STATE_CONSUMED",
				);
			}
			for (const tag of [
				"x",
				null,
				new Uint8Array(0),
				new Uint8Array(63),
				new Uint8Array(65),
			]) {
				const ia = cpaceInitiator(a);
				const rb = cpaceResponder(randomParams().b, ia.message);
				expectFailure(
					ia.receive(rb.message, tag as unknown as Uint8Array),
					"CONFIRMATION_FAILED",
				);
			}
			// A malformed message is reported before a malformed tag.
			expectFailure(
				cpaceInitiator(a).receive(
					new Uint8Array(3),
					"x" as unknown as Uint8Array,
				),
				"INVALID_MESSAGE",
			);
		});

		test("malformed initiator messages are rejected by the responder", () => {
			const { a, b } = randomParams();
			const good = cpaceInitiator(a).message;
			const y = good.slice(1, 33);
			const cases: Uint8Array[] = [
				new Uint8Array(0),
				good.subarray(0, 20),
				good.subarray(0, good.length - 1),
				concat(good, Uint8Array.of(0)),
				lvCat(new Uint8Array(31), utf8("x")),
				lvCat(new Uint8Array(33), utf8("x")),
				// Non-minimal LEB128 length for AD.
				concat(
					good.subarray(0, 33),
					Uint8Array.of(0x83, 0x00, 0x41, 0x44, 0x61),
				),
				// Over-long length prefix.
				concat(
					good.subarray(0, 33),
					Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x01),
				),
				lvCat(y, new Uint8Array(CPACE_LIMITS.maxAdLength + 1)),
				// Empty AD.
				lvCat(y, new Uint8Array(0)),
			];
			for (const msg of cases) {
				expectCpaceError(() => cpaceResponder(b, msg), "INVALID_MESSAGE");
			}
			expectCpaceError(
				() => cpaceResponder(b, "x" as unknown as Uint8Array),
				"INVALID_MESSAGE",
			);
			// A peer AD of exactly the maximum length is accepted.
			const ad = new Uint8Array(CPACE_LIMITS.maxAdLength).fill(7);
			const ia = cpaceInitiator({ ...a, ad });
			const rb = cpaceResponder(b, ia.message);
			const ra = ia.receive(rb.message, rb.confirmationTag);
			expect(ra.ok).toBe(true);
			if (!ra.ok) return;
			expect(rb.verify(ra.confirmationTag)).toEqual({ ok: true, peerAd: ad });
		});

		test("reflection: MSGa reflected as MSGb is rejected before any tag is checked", () => {
			const { a } = randomParams();
			const ia = cpaceInitiator(a);
			expectFailure(ia.receive(ia.message, new Uint8Array(64)), "REFLECTION");
			expect(ia.consumed).toBe(true);
		});

		test("reflection: reflected point with a different AD is also rejected", () => {
			const { a } = randomParams();
			const ia = cpaceInitiator(a);
			const reflected = lvCat(ia.message.slice(1, 33), utf8("other"));
			expectFailure(ia.receive(reflected, new Uint8Array(64)), "REFLECTION");
		});

		test("reflection: the responder does not accept its own Tb as Ta", () => {
			const { a, b } = randomParams();
			const rb = cpaceResponder(b, cpaceInitiator(a).message);
			expect(rb.verify(rb.confirmationTag)).toEqual({ ok: false });
		});

		test("single use: initiator, second receive fails, also after a failed first call", () => {
			const { a, b } = randomParams();
			const ia = cpaceInitiator(a);
			const rb = cpaceResponder(b, ia.message);
			expect(ia.receive(rb.message, rb.confirmationTag).ok).toBe(true);
			expectFailure(
				ia.receive(rb.message, rb.confirmationTag),
				"STATE_CONSUMED",
			);
			const ia2 = cpaceInitiator(a);
			const rb2 = cpaceResponder(b, ia2.message);
			expectFailure(
				ia2.receive(rb2.message, new Uint8Array(64)),
				"CONFIRMATION_FAILED",
			);
			expectFailure(
				ia2.receive(rb2.message, rb2.confirmationTag),
				"STATE_CONSUMED",
			);
			// The message stays readable after the object is used up.
			expect(ia2.message.length).toBeGreaterThan(33);
		});

		test("single use: responder, verify works once, also after a failed first call", () => {
			const { a, b } = randomParams();
			const ia = cpaceInitiator(a);
			const rb = cpaceResponder(b, ia.message);
			const ra = ia.receive(rb.message, rb.confirmationTag);
			if (!ra.ok) throw new Error("run failed");
			expect(rb.verify(ra.confirmationTag).ok).toBe(true);
			expect(rb.verify(ra.confirmationTag)).toEqual({ ok: false });

			const ia2 = cpaceInitiator(a);
			const rb2 = cpaceResponder(b, ia2.message);
			const ra2 = ia2.receive(rb2.message, rb2.confirmationTag);
			if (!ra2.ok) throw new Error("run failed");
			for (const bad of [
				new Uint8Array(64),
				"x",
				null,
				ra2.confirmationTag.subarray(0, 63),
			]) {
				const rb3 = cpaceResponder(b, ia2.message);
				expect(rb3.verify(bad as unknown as Uint8Array)).toEqual({ ok: false });
				expect(rb3.consumed).toBe(true);
			}
			expect(rb2.verify(new Uint8Array(64))).toEqual({ ok: false });
			expect(rb2.consumed).toBe(true);
			expect(rb2.verify(ra2.confirmationTag)).toEqual({ ok: false });
			// Message and tag stay readable after the object is used up.
			expect(rb2.message.length).toBeGreaterThan(33);
			expect(rb2.confirmationTag.length).toBe(64);
		});

		test("parameter limits and type checks", () => {
			const base: CpaceParams = {
				password: utf8("8741"),
				sid: new Uint8Array(32).fill(1),
				ci: utf8("bob#25"),
				ad: utf8("keys"),
			};
			const L = CPACE_LIMITS;
			const bytes = (n: number): Uint8Array => new Uint8Array(n).fill(0x61);
			const msgA = cpaceInitiator(base).message;
			const ok = (params: CpaceParams): void => {
				expect(cpaceInitiator(params).message.length).toBeGreaterThan(33);
				expect(cpaceResponder(params, msgA).message.length).toBeGreaterThan(33);
			};
			const bad = (params: CpaceParams): void => {
				expectCpaceError(() => cpaceInitiator(params), "INVALID_PARAMS");
				expectCpaceError(() => cpaceResponder(params, msgA), "INVALID_PARAMS");
				// Params are checked before the message.
				expectCpaceError(
					() => cpaceResponder(params, new Uint8Array(0)),
					"INVALID_PARAMS",
				);
			};
			bad({ ...base, sid: bytes(L.minSidLength - 1) });
			ok({ ...base, sid: bytes(L.minSidLength) });
			ok({ ...base, sid: bytes(L.maxSidLength) });
			bad({ ...base, sid: bytes(L.maxSidLength + 1) });
			ok({ ...base, ci: bytes(0) });
			ok({ ...base, ci: bytes(L.maxCiLength) });
			bad({ ...base, ci: bytes(L.maxCiLength + 1) });
			bad({ ...base, password: bytes(0) });
			ok({ ...base, password: bytes(1) });
			ok({ ...base, password: bytes(L.maxPasswordLength) });
			bad({ ...base, password: bytes(L.maxPasswordLength + 1) });
			bad({ ...base, ad: bytes(0) });
			ok({ ...base, ad: bytes(1) });
			ok({ ...base, ad: bytes(L.maxAdLength) });
			bad({ ...base, ad: bytes(L.maxAdLength + 1) });
			bad({ ...base, ci: "x" as unknown as Uint8Array });
			bad({ ...base, sid: [1, 2] as unknown as Uint8Array });
			bad({ ...base, password: undefined as unknown as Uint8Array });
			bad(null as unknown as CpaceParams);
			bad(undefined as unknown as CpaceParams);
			bad("params" as unknown as CpaceParams);
		});

		test("opaque session objects", () => {
			const { a, b } = randomParams();
			const ia = cpaceInitiator(a);
			const rb = cpaceResponder(b, ia.message);
			for (const [obj, label] of [
				[ia, "[CpaceInitiator]"],
				[rb, "[CpaceResponder]"],
			] as const) {
				const Ctor = (
					obj as unknown as { constructor: new (...a: unknown[]) => unknown }
				).constructor;
				expectCpaceError(
					() => new Ctor(Symbol("x"), 1n, a.sid, a.ad),
					"INVALID_PARAMS",
				);
				expectCpaceError(() => new Ctor(), "INVALID_PARAMS");
				expect(JSON.stringify(obj)).toBe(JSON.stringify(label));
				expect(JSON.stringify({ nested: obj })).toBe(
					JSON.stringify({ nested: label }),
				);
				expect(String(obj)).toBe(label);
				expect(`${obj}`).toBe(label);
				expect(inspect(obj, { showHidden: true, depth: 10 })).toBe(label);
				expect(Bun.inspect(obj)).toContain(label);
				expect(Object.keys(obj)).toEqual([]);
				expect(Reflect.ownKeys(obj)).toEqual([]);
				expect({ ...(obj as object) }).toEqual({});
			}
		});
	});

	describe(`${impl.name}: spec/test-vectors/connect.json (crypto inputs)`, () => {
		const { encodings: e, codes } = vectors("connect.json");

		test("the device ID in the AD is the ID of its signing key", () => {
			expect(deviceIdFromSigningKey(h(e.ad.signingPublicKey))).toBe(
				e.ad.deviceId,
			);
		});

		test("a CPace run over the listed sid, CI and AD bytes", () => {
			const password = connectSecretToPassword(codes[0].parsed.secret);
			const paramsA: CpaceParams = {
				password,
				sid: h(e.sid),
				ci: h(e.ci),
				ad: h(e.adBytes),
			};
			const adB = concat(h(e.adBytes), utf8("-responder"));
			const a = cpaceInitiator(paramsA);
			expect(toHex(a.message.subarray(33))).toBe(
				toHex(prependLen(h(e.adBytes))),
			);
			const b = cpaceResponder({ ...paramsA, ad: adB }, a.message);
			const r = a.receive(b.message, b.confirmationTag);
			expect(r.ok).toBe(true);
			if (!r.ok) return;
			expect(toHex(r.peerAd)).toBe(toHex(adB));
			expect(b.verify(r.confirmationTag)).toEqual({
				ok: true,
				peerAd: h(e.adBytes),
			});
		});
	});

	describe(`${impl.name}: every length of every fixed-size argument`, () => {
		const alice = generateDeviceKeys();
		const bob = generateDeviceKeys();
		const aPub = devicePublicKeys(alice);
		const bPub = devicePublicKeys(bob);
		const lengths = Array.from({ length: 131 }, (_, n) => n);

		test("deviceIdFromSigningKey and verify", () => {
			const msg = utf8("m");
			const sig = sign(alice, msg);
			for (const n of lengths) {
				const key = concat(aPub.signing, new Uint8Array(100)).subarray(0, n);
				if (n === 32) {
					expect(deviceIdFromSigningKey(key).length).toBe(22);
					expect(verify(key, msg, sig)).toBe(true);
				} else {
					expectCode(() => deviceIdFromSigningKey(key), "invalid_input");
					expect(verify(key, msg, sig)).toBe(false);
				}
				const s = concat(sig, new Uint8Array(100)).subarray(0, n);
				expect(verify(aPub.signing, msg, s)).toBe(n === 64);
			}
		});

		test("seal and open", async () => {
			const pt = utf8("x");
			const aad = new Uint8Array(0);
			const sealed = await seal(alice, bPub.encryption, pt, aad);
			for (const n of lengths) {
				const key = concat(bPub.encryption, new Uint8Array(100)).subarray(0, n);
				if (n === 32) {
					expect((await seal(alice, key, pt, aad)).enc.length).toBe(32);
				} else {
					await expectRejection(seal(alice, key, pt, aad), "invalid_input");
				}
				const sender = concat(aPub.encryption, new Uint8Array(100)).subarray(
					0,
					n,
				);
				const enc = concat(sealed.enc, new Uint8Array(100)).subarray(0, n);
				const ct = concat(sealed.ciphertext, new Uint8Array(120)).subarray(
					0,
					n,
				);
				if (n !== 32) {
					await expectRejection(
						open(bob, sender, sealed.enc, sealed.ciphertext, aad),
						"invalid_input",
					);
					await expectRejection(
						open(bob, aPub.encryption, enc, sealed.ciphertext, aad),
						"open_failed",
					);
				}
				if (n !== sealed.ciphertext.length) {
					await expectRejection(
						open(bob, aPub.encryption, sealed.enc, ct, aad),
						"open_failed",
					);
				}
			}
			expect(
				toHex(
					await open(bob, aPub.encryption, sealed.enc, sealed.ciphertext, aad),
				),
			).toBe(toHex(pt));
		});

		test("wrap and unwrap", () => {
			const wk = sequence(1, 32);
			const wrapped = wrapDeviceKeys(alice, wk);
			for (const n of lengths) {
				const key = concat(wk, new Uint8Array(100)).subarray(0, n);
				if (n !== 32) {
					expectCode(() => wrapDeviceKeys(alice, key), "invalid_input");
					expectCode(() => unwrapDeviceKeys(wrapped, key), "invalid_input");
				}
				const blob = concat(wrapped, new Uint8Array(30)).subarray(0, n);
				if (n !== 105) {
					expectCode(() => unwrapDeviceKeys(blob, wk), "unwrap_failed");
				}
			}
			for (let version = 0; version < 256; version++) {
				if (version === 1) continue;
				const blob = wrapped.slice();
				blob[0] = version;
				expectCode(() => unwrapDeviceKeys(blob, wk), "unsupported_version");
			}
			expect(devicePublicKeys(unwrapDeviceKeys(wrapped, wk))).toEqual(aPub);
		});

		test("CPace messages and tags", () => {
			const params: CpaceParams = {
				password: utf8("8741"),
				sid: sequence(1, 16),
				ci: new Uint8Array(0),
				ad: utf8("a"),
			};
			const a = cpaceInitiator(params);
			const b = cpaceResponder({ ...params, ad: utf8("b") }, a.message);
			for (let n = 0; n < a.message.length; n++) {
				expectCpaceError(
					() => cpaceResponder(params, a.message.subarray(0, n)),
					"INVALID_MESSAGE",
				);
				expectFailure(
					cpaceInitiator(params).receive(
						b.message.subarray(0, n),
						b.confirmationTag,
					),
					"INVALID_MESSAGE",
				);
			}
			for (const n of lengths) {
				if (n === 64) continue;
				const tag = concat(b.confirmationTag, new Uint8Array(70)).subarray(
					0,
					n,
				);
				const fresh = cpaceInitiator(params);
				const responder = cpaceResponder(
					{ ...params, ad: utf8("b") },
					fresh.message,
				);
				const padded = concat(responder.confirmationTag, new Uint8Array(70));
				expectFailure(
					fresh.receive(responder.message, padded.subarray(0, n)),
					"CONFIRMATION_FAILED",
				);
				expect(responder.verify(tag)).toEqual({ ok: false });
			}
			// Oversized peer input is rejected like any other malformed input.
			const huge = new Uint8Array(200_000).fill(0x41);
			expectCpaceError(
				() => cpaceResponder(params, concat(a.message, huge)),
				"INVALID_MESSAGE",
			);
			expectFailure(
				cpaceInitiator(params).receive(concat(b.message, huge), huge),
				"INVALID_MESSAGE",
			);
			expect(cpaceResponder(params, a.message).verify(huge)).toEqual({
				ok: false,
			});
			expectCode(
				() => unwrapDeviceKeys(huge, sequence(1, 32)),
				"unsupported_version",
			);
			expect(verify(huge, huge, huge)).toBe(false);
			expectCpaceError(
				() => connectSecretToPassword("8".repeat(100_000)),
				"INVALID_PARAMS",
			);
		});
	});

	describe(`${impl.name}: connectSecretToPassword`, () => {
		test("accepts exactly 4 ASCII digits", () => {
			expect(connectSecretToPassword("8741")).toEqual(utf8("8741"));
			expect(connectSecretToPassword("0000")).toEqual(utf8("0000"));
			expect(connectSecretToPassword("9999")).toBeInstanceOf(Uint8Array);
		});

		test("rejects anything else", () => {
			for (const bad of [
				"",
				"874",
				"87410",
				"87a1",
				" 8741",
				"8741 ",
				"8741\n",
				"\n8741",
				`${String.fromCharCode(0x0668)}741`,
				`${String.fromCharCode(0xff18)}741`,
				"-874",
				"+874",
				"8.41",
				"1e10",
				"12\u00e9",
				"\ud800741",
				"874\udc00",
			]) {
				expectCpaceError(() => connectSecretToPassword(bad), "INVALID_PARAMS");
			}
			for (const bad of [
				8741,
				null,
				undefined,
				["8", "7", "4", "1"],
				utf8("8741"),
			]) {
				expectCpaceError(
					() => connectSecretToPassword(bad as unknown as string),
					"INVALID_PARAMS",
				);
			}
		});
	});
}
