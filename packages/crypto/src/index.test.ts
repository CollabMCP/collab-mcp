// Tests of the WebAssembly wrapper on its own: the normative vectors through the
// public API and the test-only module, the export list, and the opacity of the
// handles. The exhaustive suite that runs against both implementations is in
// packages/crypto-conformance.
import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import * as api from "./index.ts";
import {
	CpaceError,
	CryptoError,
	type CryptoErrorCode,
	type DeviceKeys,
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
	open,
	packageName,
	seal,
	sign,
	unwrapDeviceKeys,
	verify,
	wrapDeviceKeys,
} from "./index.ts";
import { buildCryptoVectors } from "./test-vectors.ts";
import {
	unsafeCpaceInitiatorWithScalar,
	unsafeCpaceResponderWithScalar,
	unsafeDeviceKeysFromSecrets,
	unsafeOpenWithInfo,
	unsafeSealWithIkmE,
	unsafeWrapDeviceKeysWithNonce,
} from "./testing/unsafe-deterministic.ts";

function h(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
	}
	return out;
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// biome-ignore lint/suspicious/noExplicitAny: test vectors are untyped JSON
async function vectors(name: string): Promise<any> {
	return Bun.file(
		new URL(`../../../spec/test-vectors/${name}`, import.meta.url),
	).json();
}

function expectCode(fn: () => unknown, code: CryptoErrorCode): void {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(CryptoError);
		expect((e as CryptoError).code).toBe(code);
		return;
	}
	throw new Error(`expected CryptoError ${code}`);
}

test("package is wired", () => {
	expect(packageName).toBe("@collab-mcp/crypto");
});

test("exports are exactly those of @collab-mcp/crypto", () => {
	expect(Object.keys(api).sort()).toEqual(
		[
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
		].sort(),
	);
});

describe("spec/test-vectors/crypto.json through the WebAssembly module", () => {
	test("every derived value is reproduced from its inputs", async () => {
		const v = await vectors("crypto.json");
		const keys = v.deviceKeys.map(
			(k: { signingSeed: string; encryptionSecret: string }) =>
				unsafeDeviceKeysFromSecrets(h(k.signingSeed), h(k.encryptionSecret)),
		) as DeviceKeys[];
		const [alice, bob] = keys as [DeviceKeys, DeviceKeys];
		for (const [i, k] of v.deviceKeys.entries()) {
			const pub = devicePublicKeys(keys[i] as DeviceKeys);
			expect(toHex(pub.signing)).toBe(k.signingPublicKey);
			expect(toHex(pub.encryption)).toBe(k.encryptionPublicKey);
		}
		expect(api.DEVICE_ID_PREFIX).toBe(v.deviceId.prefix);
		for (const c of v.deviceId.cases) {
			expect(deviceIdFromSigningKey(h(c.signingPublicKey))).toBe(c.deviceId);
		}

		expect(toHex(sign(alice, h(v.signature.message)))).toBe(
			v.signature.signature,
		);

		const w = v.wrappedDeviceKeys;
		const wrapped = unsafeWrapDeviceKeysWithNonce(
			alice,
			h(w.wrappingKey),
			h(w.nonce),
		);
		expect(toHex(wrapped)).toBe(w.wrapped);
		expect(wrapped.length).toBe(api.WRAPPED_LENGTH);
		const unwrapped = unwrapDeviceKeys(h(w.wrapped), h(w.wrappingKey));
		expect(devicePublicKeys(unwrapped)).toEqual(devicePublicKeys(alice));

		const s = v.hpkeAuthSeal;
		expect(toHex(new TextEncoder().encode(api.HPKE_INFO))).toBe(s.info);
		expect([s.kemId, s.kdfId, s.aeadId]).toEqual([
			api.HPKE_KEM_ID,
			api.HPKE_KDF_ID,
			api.HPKE_AEAD_ID,
		]);
		const sealed = unsafeSealWithIkmE(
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
			sealed.enc,
			sealed.ciphertext,
			h(s.aad),
		);
		expect(toHex(opened)).toBe(s.plaintext);
	});
});

describe("spec/test-vectors/crypto.json", () => {
	test("is reproduced exactly by the vector builder", async () => {
		expect(await buildCryptoVectors()).toEqual(await vectors("crypto.json"));
	});
});

describe("RFC and edge-case vectors through the WebAssembly module", () => {
	test("RFC 8032 7.1 TEST 1-3", async () => {
		const v = await vectors("rfc8032-ed25519.json");
		for (const c of v.vectors) {
			const keys = unsafeDeviceKeysFromSecrets(
				h(c.secretKey),
				new Uint8Array(32).fill(7),
			);
			expect(toHex(devicePublicKeys(keys).signing)).toBe(c.publicKey);
			const signature = sign(keys, h(c.message));
			expect(toHex(signature)).toBe(c.signature);
			expect(verify(h(c.publicKey), h(c.message), signature)).toBe(true);
		}
	});

	test("RFC 7748 6.1 public keys", async () => {
		const { diffieHellman: dh } = await vectors("rfc7748-x25519.json");
		const seed = new Uint8Array(32).fill(1);
		const alice = unsafeDeviceKeysFromSecrets(seed, h(dh.alicePrivate));
		const bob = unsafeDeviceKeysFromSecrets(seed, h(dh.bobPrivate));
		expect(toHex(devicePublicKeys(alice).encryption)).toBe(dh.alicePublic);
		expect(toHex(devicePublicKeys(bob).encryption)).toBe(dh.bobPublic);
	});

	test("Ed25519 edge cases: exact accept/reject of spec 3.1", async () => {
		const v = await vectors("ed25519-edge-cases.json");
		expect(v.cases.length).toBe(15);
		for (const c of v.cases) {
			expect(verify(h(c.publicKey), h(c.message), h(c.signature))).toBe(
				c.valid,
			);
		}
	});

	test("RFC 9180 A.2.3: single-shot seal and open", async () => {
		const { vector: v } = await vectors(
			"rfc9180-auth-x25519-sha256-chacha20poly1305.json",
		);
		const seed = new Uint8Array(32).fill(1);
		const sender = unsafeDeviceKeysFromSecrets(seed, h(v.skSm));
		const recipient = unsafeDeviceKeysFromSecrets(seed, h(v.skRm));
		expect(toHex(devicePublicKeys(sender).encryption)).toBe(v.pkSm);
		expect(toHex(devicePublicKeys(recipient).encryption)).toBe(v.pkRm);
		const e0 = v.encryptions[0];
		expect(e0.nonce).toBe(v.base_nonce);
		const sealed = unsafeSealWithIkmE(
			sender,
			h(v.pkRm),
			h(e0.pt),
			h(e0.aad),
			h(v.info),
			h(v.ikmE),
		);
		expect(toHex(sealed.enc)).toBe(v.enc);
		expect(toHex(sealed.ciphertext)).toBe(e0.ct);
		const opened = unsafeOpenWithInfo(
			recipient,
			h(v.pkSm),
			h(v.enc),
			h(e0.ct),
			h(e0.aad),
			h(v.info),
		);
		expect(toHex(opened)).toBe(e0.pt);
	});

	test("CPace B.3 with fixed scalars and the local tag known answers", async () => {
		const { protocol: p } = await vectors("cpace-ristretto255-sha512.json");
		// Local known answers for the B.3 run, NOT from the draft.
		const KAT_TA =
			"30478d28d83ae3b214295e91f4a3eb62999a8ed94575075db4a7d3bc3e4d26f16c51adba12dc7771372637a46b5134e0937cddd7d820bfdd83be335e339eb57a";
		const KAT_TB =
			"e927a7da291676f8878caae9cb70407d2f14117e6f9ff9adcfda797c4bcf2bd2fefd2ca3f2ddcce81b7386996c895b2f359010cc92069d5ff4ad49a977de79a6";
		const paramsA = {
			password: h(p.PRS),
			sid: h(p.sid),
			ci: h(p.CI),
			ad: h(p.ADa),
		};
		const a = unsafeCpaceInitiatorWithScalar(paramsA, h(p.ya));
		expect(toHex(a.message)).toBe(`20${p.Ya}03${p.ADa}`);
		const b = unsafeCpaceResponderWithScalar(
			{ ...paramsA, ad: h(p.ADb) },
			a.message,
			h(p.yb),
		);
		expect(toHex(b.message)).toBe(`20${p.Yb}03${p.ADb}`);
		expect(toHex(b.confirmationTag)).toBe(KAT_TB);
		expect(toHex(a.message) + toHex(b.message)).toBe(p.transcriptIr);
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
});

describe("round trips with fresh randomness", () => {
	test("seal/open, wrap/unwrap, sign/verify, CPace", async () => {
		const alice = generateDeviceKeys();
		const bob = generateDeviceKeys();
		const aPub = devicePublicKeys(alice);
		const bPub = devicePublicKeys(bob);
		const pt = new TextEncoder().encode("hello");
		const aad = new TextEncoder().encode("aad");
		const sealed = await seal(alice, bPub.encryption, pt, aad);
		expect(
			await open(bob, aPub.encryption, sealed.enc, sealed.ciphertext, aad),
		).toEqual(pt);
		const wrappingKey = api.randomBytes(32);
		const again = unwrapDeviceKeys(
			wrapDeviceKeys(alice, wrappingKey),
			wrappingKey,
		);
		expect(devicePublicKeys(again)).toEqual(aPub);
		expect(verify(aPub.signing, pt, sign(again, pt))).toBe(true);
		expect(verify(bPub.signing, pt, sign(again, pt))).toBe(false);

		const params = {
			password: api.connectSecretToPassword("8741"),
			sid: api.randomBytes(32),
			ci: new TextEncoder().encode("bob#25"),
			ad: new TextEncoder().encode("alice"),
		};
		const a = api.cpaceInitiator(params);
		const b = api.cpaceResponder(
			{ ...params, ad: new TextEncoder().encode("bob") },
			a.message,
		);
		const r = a.receive(b.message, b.confirmationTag);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(b.verify(r.confirmationTag)).toEqual({
			ok: true,
			peerAd: params.ad,
		});
	});

	test("failures are CryptoError and CpaceError with the right code", async () => {
		const alice = generateDeviceKeys();
		expectCode(
			() => deviceIdFromSigningKey(new Uint8Array(31)),
			"invalid_input",
		);
		expectCode(
			() => wrapDeviceKeys(alice, new Uint8Array(31)),
			"invalid_input",
		);
		expectCode(
			() => unwrapDeviceKeys(new Uint8Array(105), new Uint8Array(32)),
			"unsupported_version",
		);
		expectCode(
			() => unwrapDeviceKeys(new Uint8Array(0), new Uint8Array(32)),
			"unwrap_failed",
		);
		expectCode(() => api.randomBytes(-1), "invalid_input");
		const failure = await seal(
			alice,
			new Uint8Array(32),
			new Uint8Array(1),
			new Uint8Array(0),
		).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(CryptoError);
		expect((failure as CryptoError).code).toBe("seal_failed");
		expect((failure as CryptoError).message).toBe("HPKE seal failed");
		expect(() => api.connectSecretToPassword("87a1")).toThrow(CpaceError);
	});
});

describe("handles leak no secret bytes", () => {
	const seed = Uint8Array.from({ length: 32 }, (_, i) => 0x11 + i);
	const secret = Uint8Array.from({ length: 32 }, (_, i) => 0x91 + i);
	const k = unsafeDeviceKeysFromSecrets(seed, secret);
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

	test("JSON, inspect, String, keys, clone", () => {
		const json = JSON.stringify(k);
		assertNoSecret(json);
		expect(JSON.parse(json)).toEqual({
			type: "DeviceKeys",
			deviceId: deviceIdFromSigningKey(devicePublicKeys(k).signing),
		});
		assertNoSecret(inspect(k, { showHidden: true, depth: 10 }));
		assertNoSecret(inspect({ k }, { showHidden: true, depth: 10 }));
		assertNoSecret(String(k));
		assertNoSecret(Bun.inspect(k));
		expect(String(k)).toBe(
			`[DeviceKeys ${deviceIdFromSigningKey(devicePublicKeys(k).signing)}]`,
		);
		expect(Reflect.ownKeys(k)).toEqual([]);
		expect(Object.isFrozen(k)).toBe(true);
		const proto = Object.getPrototypeOf(k) as object;
		for (const name of Reflect.ownKeys(proto)) {
			const d = Object.getOwnPropertyDescriptor(proto, name);
			expect(d?.get).toBeUndefined();
		}
		const clone = structuredClone(k) as unknown;
		assertNoSecret(JSON.stringify(clone) ?? "");
		expect({ ...k }).toEqual({});
		expectCode(
			() => sign(clone as DeviceKeys, new Uint8Array(1)),
			"invalid_input",
		);
	});

	test("handles and sessions cannot be constructed or forged", () => {
		const Ctor = (
			k as unknown as { constructor: new (...a: unknown[]) => unknown }
		).constructor;
		expect(() => new Ctor(Symbol("x"), {})).toThrow();
		expectCode(
			() => sign({} as DeviceKeys, new Uint8Array(1)),
			"invalid_input",
		);
		expectCode(
			() => devicePublicKeys(null as unknown as DeviceKeys),
			"invalid_input",
		);
		const params = {
			password: api.connectSecretToPassword("8741"),
			sid: api.randomBytes(16),
			ci: new Uint8Array(0),
			ad: new Uint8Array([1]),
		};
		const a = api.cpaceInitiator(params);
		const SessionCtor = (
			a as unknown as { constructor: new (...a: unknown[]) => unknown }
		).constructor;
		expect(() => new SessionCtor(Symbol("x"), {})).toThrow(CpaceError);
		expect(JSON.stringify(a)).toBe('"[CpaceInitiator]"');
		expect(String(a)).toBe("[CpaceInitiator]");
		expect(inspect(a)).toBe("[CpaceInitiator]");
		expect(Reflect.ownKeys(a)).toEqual([]);
	});
});

describe("unsafe deterministic helpers stay out of production code", () => {
	test("production modules do not import the test module or the test build", async () => {
		const dir = new URL("./", import.meta.url).pathname;
		const glob = new Bun.Glob("**/*.ts");
		let checked = 0;
		for await (const file of glob.scan(dir)) {
			if (file.endsWith(".test.ts") || file.startsWith("testing/")) continue;
			if (file.startsWith("generated/")) continue;
			if (file === "test-vectors.ts") continue;
			const text = await Bun.file(`${dir}${file}`).text();
			expect(text).not.toMatch(/from\s+"[^"]*testing\//);
			expect(text).not.toMatch(/generated\/testing/);
			const code = text
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\/\/.*$/gm, "");
			expect(code).not.toMatch(/\bunsafe[A-Z]\w*/);
			checked++;
		}
		expect(checked).toBeGreaterThan(5);
	});

	test("the production WebAssembly module has no fixed-randomness exports", async () => {
		const prod = await import("./generated/prod/collab_crypto.js");
		const testing = await import("./generated/testing/collab_crypto.js");
		const unsafeNames = (m: object) =>
			Object.keys(m).filter((n) => /unsafe/i.test(n));
		expect(unsafeNames(prod)).toEqual([]);
		expect(unsafeNames(testing).length).toBeGreaterThan(0);
		// Also not in the binary itself.
		const { WASM_BASE64 } = await import("./generated/prod/wasm-base64.ts");
		const bytes = Buffer.from(WASM_BASE64, "base64");
		const exportNames = WebAssembly.Module.exports(
			new WebAssembly.Module(bytes),
		).map((e) => e.name);
		expect(
			exportNames.filter((n) => /unsafe|scalar|secrets|nonce|ikm/i.test(n)),
		).toEqual([]);
		expect(exportNames).toContain("wrapDeviceKeys");
	});
});
