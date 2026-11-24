// Differential tests between the package (@collab-mcp/crypto, Rust compiled to
// WebAssembly) and the TypeScript reference in ./reference: the same inputs, valid,
// invalid and randomly mutated, must give byte-identical outputs or the same
// failure (error class, code and message), and everything one implementation
// produces must be accepted by the other.
//
// Inputs come from a seeded generator, so a failure can be reproduced:
//   COLLAB_CRYPTO_CONFORMANCE_SEED=<n|random>     default: fixed seed
//   COLLAB_CRYPTO_CONFORMANCE_ITERATIONS=<scale>  default: 1
import { describe, expect, test } from "bun:test";
import {
	type CpaceParams,
	type Implementation,
	implementations,
} from "./api.ts";
import {
	concat,
	differentialSeed,
	GROUP_ORDER_LE,
	h,
	iterations,
	LOW_ORDER_U,
	lvCat,
	SPECIAL_EDWARDS,
	sequence,
	TestRandom,
	toHex,
	utf8,
	vectors,
} from "./util.ts";

type Impl = Implementation<unknown>;
const [ts, rs] = implementations as [Impl, Impl];
const seed = differentialSeed();

/** A comparable description of what a call did. */
type Outcome =
	| { ok: true; value: unknown }
	| { ok: false; name: string; code: unknown; message: string };

function describeValue(value: unknown): unknown {
	if (value instanceof Uint8Array) return `bytes:${toHex(value)}`;
	if (Array.isArray(value)) return value.map(describeValue);
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) out[k] = describeValue(v);
		return out;
	}
	return value;
}

function describeError(e: unknown): Outcome {
	if (e instanceof Error) {
		return {
			ok: false,
			name: e.name,
			code: (e as { code?: unknown }).code,
			message: e.message,
		};
	}
	return { ok: false, name: "non-error", code: undefined, message: String(e) };
}

function outcome(fn: () => unknown): Outcome {
	try {
		return { ok: true, value: describeValue(fn()) };
	} catch (e) {
		return describeError(e);
	}
}

async function outcomeAsync(fn: () => Promise<unknown>): Promise<Outcome> {
	try {
		return { ok: true, value: describeValue(await fn()) };
	} catch (e) {
		return describeError(e);
	}
}

/** Runs `fn` on both implementations and requires the same outcome. */
function same(fn: (impl: Impl) => unknown, label = ""): Outcome {
	const a = outcome(() => fn(ts));
	const b = outcome(() => fn(rs));
	if (JSON.stringify(a) !== JSON.stringify(b)) {
		throw new Error(
			`implementations differ (seed ${seed}) ${label}\n  typescript: ${JSON.stringify(a)}\n  rust:       ${JSON.stringify(b)}`,
		);
	}
	return a;
}

async function sameAsync(
	fn: (impl: Impl) => Promise<unknown>,
	label = "",
): Promise<Outcome> {
	const a = await outcomeAsync(() => fn(ts));
	const b = await outcomeAsync(() => fn(rs));
	if (JSON.stringify(a) !== JSON.stringify(b)) {
		throw new Error(
			`implementations differ (seed ${seed}) ${label}\n  typescript: ${JSON.stringify(a)}\n  rust:       ${JSON.stringify(b)}`,
		);
	}
	return a;
}

/** Counts outcomes per class, to check that a fuzz loop reached both sides. */
class Tally {
	readonly counts = new Map<string, number>();

	add(o: Outcome): void {
		const key = o.ok ? "ok" : String(o.code ?? o.name);
		this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
	}

	get(key: string): number {
		return this.counts.get(key) ?? 0;
	}
}

function flipBit(rnd: TestRandom, bytes: Uint8Array): Uint8Array {
	const out = bytes.slice();
	if (out.length === 0) return out;
	const i = rnd.int(out.length);
	out[i] = (out[i] as number) ^ (1 << rnd.int(8));
	return out;
}

/** The same device identity in both implementations. */
function keyPair(
	signingSeed: Uint8Array,
	encryptionSecret: Uint8Array,
): Map<Impl, unknown> {
	return new Map(
		[ts, rs].map((impl) => [
			impl,
			impl.testing.unsafeDeviceKeysFromSecrets(signingSeed, encryptionSecret),
		]),
	);
}

const BAD_TYPES: unknown[] = ["x", null, undefined, 7, [1, 2, 3], {}];

describe("identical surface", () => {
	test("export lists and constants are identical", () => {
		expect(Object.keys(rs.api).sort()).toEqual(Object.keys(ts.api).sort());
		expect(Object.keys(rs.testing)).toEqual(
			expect.arrayContaining(Object.keys(ts.testing)),
		);
		const tsApi = ts.api as unknown as Record<string, unknown>;
		const rsApi = rs.api as unknown as Record<string, unknown>;
		let constants = 0;
		for (const name of Object.keys(tsApi)) {
			expect(typeof rsApi[name]).toBe(typeof tsApi[name]);
			if (typeof tsApi[name] === "function") {
				expect((rsApi[name] as { length: number }).length).toBe(
					(tsApi[name] as { length: number }).length,
				);
				continue;
			}
			if (name === "packageName") continue;
			expect(rsApi[name]).toEqual(tsApi[name]);
			constants++;
		}
		expect(constants).toBe(12);
		expect(Object.keys(tsApi)).toContain("disposeDeviceKeys");
		expect(ts.api.packageName).toBe(
			"@collab-mcp/crypto (typescript reference)",
		);
		expect(rs.api.packageName).toBe("@collab-mcp/crypto");
	});

	test("error classes have the same shape", () => {
		same((impl) => {
			const e = new impl.api.CryptoError("seal_failed", "text");
			return [e.name, e.code, e.message, Object.keys(e).sort(), String(e)];
		});
		same((impl) => {
			const e = new impl.api.CpaceError("INTERNAL", "text");
			return [e.name, e.code, e.message, Object.keys(e).sort(), String(e)];
		});
	});
});

describe("identical failures for invalid arguments", () => {
	const keys = keyPair(sequence(1, 32), sequence(2, 32));
	const peer = keyPair(sequence(3, 32), sequence(4, 32));
	const peerPublic = ts.api.devicePublicKeys(peer.get(ts));
	const ownPublic = ts.api.devicePublicKeys(keys.get(ts));
	const pt = utf8("plaintext");
	const aad = utf8("aad");
	const sealed = ts.testing.unsafeSealWithIkmE(
		peer.get(ts),
		ownPublic.encryption,
		pt,
		aad,
		utf8(ts.api.HPKE_INFO),
		sequence(9, 32),
	);

	test("helpers, device IDs, signatures", () => {
		for (const n of [
			-1,
			0,
			1,
			1.5,
			Number.NaN,
			65536,
			2 ** 20 + 1,
			2 ** 32,
			"8",
			null,
		]) {
			const o = same((impl) => impl.api.randomBytes(n as number).length);
			if (
				typeof n === "number" &&
				Number.isInteger(n) &&
				n >= 0 &&
				n <= 65536
			) {
				expect(o).toEqual({ ok: true, value: n });
			} else {
				expect(o.ok).toBe(false);
			}
		}
		const byteLike = [
			new Uint8Array(0),
			new Uint8Array(32),
			new Uint8Array(33),
			...BAD_TYPES,
		];
		for (const a of byteLike) {
			same((impl) => impl.api.deviceIdFromSigningKey(a as Uint8Array));
			for (const b of byteLike) {
				same((impl) =>
					impl.api.constantTimeEqual(a as Uint8Array, b as Uint8Array),
				);
				same((impl) =>
					impl.api.verify(a as Uint8Array, b as Uint8Array, new Uint8Array(64)),
				);
				same((impl) =>
					impl.api.verify(new Uint8Array(32), a as Uint8Array, b as Uint8Array),
				);
			}
			same((impl) => impl.api.sign(keys.get(impl), a as Uint8Array));
			same((impl) => impl.api.sign(a, new Uint8Array(1)));
			same((impl) => impl.api.devicePublicKeys(a));
			same((impl) => impl.api.disposeDeviceKeys(a));
		}
	});

	test("wrap and unwrap: every combination of blob and wrapping key", () => {
		const wk = sequence(0x50, 32);
		const nonce = sequence(0x70, 24);
		const good = ts.testing.unsafeWrapDeviceKeysWithNonce(
			keys.get(ts),
			wk,
			nonce,
		);
		const v2 = good.slice();
		v2[0] = 2;
		const tampered = good.slice();
		tampered[50] = (tampered[50] as number) ^ 1;
		const blobs: unknown[] = [
			good,
			v2,
			tampered,
			new Uint8Array(0),
			Uint8Array.of(1),
			Uint8Array.of(0),
			good.subarray(0, 104),
			concat(good, Uint8Array.of(0)),
			new Uint8Array(105),
			...BAD_TYPES,
		];
		const wrappingKeys: unknown[] = [
			wk,
			sequence(0x51, 32),
			new Uint8Array(31),
			new Uint8Array(33),
			new Uint8Array(0),
			...BAD_TYPES,
		];
		const tally = new Tally();
		for (const blob of blobs) {
			for (const key of wrappingKeys) {
				tally.add(
					same((impl) =>
						impl.api.devicePublicKeys(
							impl.api.unwrapDeviceKeys(blob as Uint8Array, key as Uint8Array),
						),
					),
				);
			}
		}
		for (const code of [
			"ok",
			"invalid_input",
			"unwrap_failed",
			"unsupported_version",
		]) {
			expect(tally.get(code)).toBeGreaterThan(0);
		}
		for (const key of wrappingKeys) {
			for (const handle of [undefined, ...BAD_TYPES]) {
				const o = same(
					(impl) =>
						impl.api.wrapDeviceKeys(
							handle === undefined ? keys.get(impl) : handle,
							key as Uint8Array,
						).length,
				);
				if (
					!(
						handle === undefined &&
						key instanceof Uint8Array &&
						key.length === 32
					)
				) {
					expect(o.ok).toBe(false);
				}
			}
			for (const n of [nonce, new Uint8Array(23), new Uint8Array(25), "x"]) {
				same((impl) =>
					impl.testing.unsafeWrapDeviceKeysWithNonce(
						keys.get(impl),
						key as Uint8Array,
						n as Uint8Array,
					),
				);
				same((impl) =>
					impl.testing.unsafeWrapDeviceKeysWithNonce(
						{},
						key as Uint8Array,
						n as Uint8Array,
					),
				);
			}
		}
		for (const a of [sequence(1, 32), new Uint8Array(31), "x"]) {
			for (const b of [sequence(2, 32), new Uint8Array(33), null]) {
				same((impl) =>
					impl.api.devicePublicKeys(
						impl.testing.unsafeDeviceKeysFromSecrets(
							a as Uint8Array,
							b as Uint8Array,
						),
					),
				);
			}
		}
	});

	test("seal: every combination of arguments", async () => {
		const handles: unknown[] = [undefined, {}, null];
		const recipients: unknown[] = [
			peerPublic.encryption,
			new Uint8Array(31),
			new Uint8Array(33),
			h(LOW_ORDER_U[0] as string),
			h(LOW_ORDER_U[4] as string),
			"x",
			null,
		];
		const texts: unknown[] = [pt, new Uint8Array(0), "x", null];
		const tally = new Tally();
		for (const handle of handles) {
			for (const recipient of recipients) {
				for (const plaintext of texts) {
					for (const ad of texts) {
						for (const info of [utf8("info"), "x"]) {
							tally.add(
								same((impl) =>
									impl.testing.unsafeSealWithIkmE(
										handle === undefined ? keys.get(impl) : handle,
										recipient as Uint8Array,
										plaintext as Uint8Array,
										ad as Uint8Array,
										info as Uint8Array,
										sequence(5, 32),
									),
								),
							);
						}
						// The public seal uses fresh randomness: compare only failures.
						const o = await sameAsync(async (impl) => {
							const s = await impl.api.seal(
								handle === undefined ? keys.get(impl) : handle,
								recipient as Uint8Array,
								plaintext as Uint8Array,
								ad as Uint8Array,
							);
							return [s.enc.length, s.ciphertext.length];
						});
						tally.add(o);
					}
				}
			}
		}
		for (const code of ["ok", "invalid_input", "seal_failed"]) {
			expect(tally.get(code)).toBeGreaterThan(0);
		}
		for (const ikm of [
			new Uint8Array(0),
			sequence(0, 7),
			sequence(0, 100),
			"x",
			null,
		]) {
			same((impl) =>
				impl.testing.unsafeSealWithIkmE(
					keys.get(impl),
					peerPublic.encryption,
					pt,
					aad,
					utf8("info"),
					ikm as Uint8Array,
				),
			);
		}
	});

	test("open: every combination of arguments", async () => {
		const handles: unknown[] = [undefined, {}, null];
		const senders: unknown[] = [
			peerPublic.encryption,
			ownPublic.encryption,
			new Uint8Array(31),
			h(LOW_ORDER_U[1] as string),
			"x",
		];
		const encs: unknown[] = [
			sealed.enc,
			new Uint8Array(31),
			new Uint8Array(33),
			h(LOW_ORDER_U[2] as string),
			sequence(1, 32),
			"x",
		];
		const cts: unknown[] = [
			sealed.ciphertext,
			sealed.ciphertext.subarray(0, 15),
			sealed.ciphertext.subarray(0, 16),
			concat(sealed.ciphertext, Uint8Array.of(0)),
			null,
		];
		const aads: unknown[] = [aad, new Uint8Array(0), "x"];
		const tally = new Tally();
		for (const handle of handles) {
			for (const sender of senders) {
				for (const enc of encs) {
					for (const ct of cts) {
						for (const ad of aads) {
							tally.add(
								await sameAsync((impl) =>
									impl.api.open(
										handle === undefined ? keys.get(impl) : handle,
										sender as Uint8Array,
										enc as Uint8Array,
										ct as Uint8Array,
										ad as Uint8Array,
									),
								),
							);
						}
					}
				}
			}
		}
		expect(tally.get("ok")).toBe(1);
		expect(tally.get("invalid_input")).toBeGreaterThan(0);
		expect(tally.get("open_failed")).toBeGreaterThan(0);
	});

	test("CPace: every combination of params and message", () => {
		const good: CpaceParams = {
			password: utf8("8741"),
			sid: sequence(1, 32),
			ci: utf8("bob#25"),
			ad: utf8("device"),
		};
		const msgA = ts.api.cpaceInitiator(good).message;
		const passwords: unknown[] = [
			good.password,
			new Uint8Array(0),
			new Uint8Array(1025),
			"8741",
			undefined,
		];
		const sids: unknown[] = [
			good.sid,
			new Uint8Array(15),
			new Uint8Array(1025),
			[1, 2],
		];
		const cis: unknown[] = [
			good.ci,
			new Uint8Array(0),
			new Uint8Array(4097),
			"x",
		];
		const ads: unknown[] = [
			good.ad,
			new Uint8Array(0),
			new Uint8Array(4097),
			null,
		];
		const messages: unknown[] = [
			msgA,
			new Uint8Array(0),
			msgA.subarray(0, 20),
			lvCat(new Uint8Array(32), utf8("ad")),
			"x",
		];
		const tally = new Tally();
		for (const password of passwords) {
			for (const sid of sids) {
				for (const ci of cis) {
					for (const ad of ads) {
						const params = { password, sid, ci, ad } as CpaceParams;
						tally.add(
							same((impl) => impl.api.cpaceInitiator(params).message.length),
						);
						for (const message of messages) {
							tally.add(
								same(
									(impl) =>
										impl.api.cpaceResponder(params, message as Uint8Array)
											.message.length,
								),
							);
						}
					}
				}
			}
		}
		for (const code of [
			"ok",
			"INVALID_PARAMS",
			"INVALID_MESSAGE",
			"INVALID_POINT",
		]) {
			expect(tally.get(code)).toBeGreaterThan(0);
		}
		for (const params of [null, undefined, "x", 1, []]) {
			same((impl) => impl.api.cpaceInitiator(params as unknown as CpaceParams));
			same((impl) =>
				impl.api.cpaceResponder(params as unknown as CpaceParams, msgA),
			);
		}
	});

	test("connectSecretToPassword on structured and random strings", () => {
		const rnd = new TestRandom(seed ^ 0x01);
		const alphabet = "0123456789 0123456789\n-+.eEaxX\u0668\uff18\ud800\u00e9";
		const tally = new Tally();
		for (let i = 0; i < iterations(2000); i++) {
			let text = "";
			const length = rnd.pick([4, 4, 4, 3, 5, 0, 1, 8]);
			for (let j = 0; j < length; j++) {
				text += alphabet.charAt(rnd.int(alphabet.length));
			}
			tally.add(same((impl) => impl.api.connectSecretToPassword(text), text));
		}
		expect(tally.get("ok")).toBeGreaterThan(0);
		expect(tally.get("INVALID_PARAMS")).toBeGreaterThan(0);
		for (const bad of BAD_TYPES) {
			same((impl) => impl.api.connectSecretToPassword(bad as string));
		}
	});
});

describe("identical behaviour of disposed handles", () => {
	test("every use of a disposed handle fails the same way", async () => {
		const disposed = keyPair(sequence(11, 32), sequence(12, 32));
		const live = keyPair(sequence(13, 32), sequence(14, 32));
		const livePublic = ts.api.devicePublicKeys(live.get(ts));
		for (const impl of [ts, rs]) impl.api.disposeDeviceKeys(disposed.get(impl));
		const m = utf8("m");
		same((impl) => impl.api.sign(disposed.get(impl), m));
		same((impl) =>
			impl.api.wrapDeviceKeys(disposed.get(impl), sequence(1, 32)),
		);
		same((impl) =>
			impl.api.wrapDeviceKeys(disposed.get(impl), sequence(1, 31)),
		);
		same((impl) => impl.api.devicePublicKeys(disposed.get(impl)));
		same((impl) => String(disposed.get(impl)));
		same((impl) => impl.api.disposeDeviceKeys(disposed.get(impl)));
		await sameAsync((impl) =>
			impl.api.seal(disposed.get(impl), livePublic.encryption, m, m),
		);
		await sameAsync((impl) =>
			impl.api.seal(disposed.get(impl), new Uint8Array(31), m, m),
		);
		await sameAsync((impl) =>
			impl.api.open(
				disposed.get(impl),
				livePublic.encryption,
				sequence(1, 32),
				sequence(1, 20),
				m,
			),
		);
		await sameAsync((impl) =>
			impl.api.open(
				disposed.get(impl),
				livePublic.encryption,
				sequence(1, 31),
				sequence(1, 20),
				m,
			),
		);
		same((impl) =>
			impl.testing.unsafeSealWithIkmE(
				disposed.get(impl),
				livePublic.encryption,
				m,
				m,
				m,
				sequence(1, 32),
			),
		);
	});
});

describe("identical outputs for identical inputs (random inputs)", () => {
	test("keys, device IDs, signatures, wrapped blobs, sealed messages", async () => {
		const rnd = new TestRandom(seed ^ 0x02);
		for (let i = 0; i < iterations(40); i++) {
			const a = keyPair(rnd.bytes(32), rnd.bytes(32));
			const b = keyPair(rnd.bytes(32), rnd.bytes(32));
			const aPub = same((impl) => impl.api.devicePublicKeys(a.get(impl)));
			same((impl) => impl.api.devicePublicKeys(b.get(impl)));
			expect(aPub.ok).toBe(true);
			const bPublic = ts.api.devicePublicKeys(b.get(ts));
			const aPublic = ts.api.devicePublicKeys(a.get(ts));
			same((impl) => impl.api.deviceIdFromSigningKey(aPublic.signing));
			const otherKey = rnd.bytes(32);
			same((impl) => impl.api.deviceIdFromSigningKey(otherKey));
			same((impl) => JSON.stringify(a.get(impl)));
			same((impl) => String(a.get(impl)));

			const message = rnd.bytes(rnd.int(300));
			const signature = same((impl) => impl.api.sign(a.get(impl), message));
			expect(signature.ok).toBe(true);
			const sig = ts.api.sign(a.get(ts), message);
			expect(
				same((impl) => impl.api.verify(aPublic.signing, message, sig)),
			).toEqual({
				ok: true,
				value: true,
			});

			const wrappingKey = rnd.bytes(32);
			const nonce = rnd.bytes(24);
			const wrapped = same((impl) =>
				impl.testing.unsafeWrapDeviceKeysWithNonce(
					a.get(impl),
					wrappingKey,
					nonce,
				),
			);
			expect(wrapped.ok).toBe(true);
			const blob = ts.testing.unsafeWrapDeviceKeysWithNonce(
				a.get(ts),
				wrappingKey,
				nonce,
			);
			expect(
				same((impl) =>
					impl.api.devicePublicKeys(
						impl.api.unwrapDeviceKeys(blob, wrappingKey),
					),
				),
			).toEqual(aPub);

			const plaintext = rnd.bytes(rnd.pick([0, 1, 31, 32, 64, 65, 500, 4000]));
			const aad = rnd.bytes(rnd.pick([0, 1, 16, 200]));
			const useProductionInfo = rnd.bool();
			const info = useProductionInfo
				? utf8(ts.api.HPKE_INFO)
				: rnd.bytes(rnd.int(80));
			const ikmE = rnd.bytes(rnd.pick([32, 32, 0, 1, 64]));
			const sealedOutcome = same((impl) =>
				impl.testing.unsafeSealWithIkmE(
					a.get(impl),
					bPublic.encryption,
					plaintext,
					aad,
					info,
					ikmE,
				),
			);
			expect(sealedOutcome.ok).toBe(true);
			const sealed = ts.testing.unsafeSealWithIkmE(
				a.get(ts),
				bPublic.encryption,
				plaintext,
				aad,
				info,
				ikmE,
			);
			const opened = await sameAsync((impl) =>
				impl.api.open(
					b.get(impl),
					aPublic.encryption,
					sealed.enc,
					sealed.ciphertext,
					aad,
				),
			);
			if (useProductionInfo) {
				expect(opened).toEqual({
					ok: true,
					value: `bytes:${toHex(plaintext)}`,
				});
			} else {
				expect(opened.ok).toBe(false);
				expect(
					toHex(
						rs.extra?.unsafeOpenWithInfo(
							b.get(rs),
							aPublic.encryption,
							sealed.enc,
							sealed.ciphertext,
							aad,
							info,
						) ?? new Uint8Array(0),
					),
				).toBe(toHex(plaintext));
			}
		}
	});
});

describe("interoperability with production randomness", () => {
	const pairs: [Impl, Impl][] = [
		[ts, ts],
		[ts, rs],
		[rs, ts],
		[rs, rs],
	];

	for (const [x, y] of pairs) {
		test(`${x.name} -> ${y.name}: wrapped keys, signatures, sealed messages`, async () => {
			const rnd = new TestRandom(seed ^ 0x03);
			for (let i = 0; i < iterations(8); i++) {
				// Keys generated in x, moved to y in wrapped form.
				const xKeys = x.api.generateDeviceKeys();
				const wrappingKey = x.api.randomBytes(32);
				const yCopy = y.api.unwrapDeviceKeys(
					x.api.wrapDeviceKeys(xKeys, wrappingKey),
					wrappingKey,
				);
				const xPublic = x.api.devicePublicKeys(xKeys);
				expect(y.api.devicePublicKeys(yCopy)).toEqual(xPublic);
				expect(y.api.deviceIdFromSigningKey(xPublic.signing)).toBe(
					x.api.deviceIdFromSigningKey(xPublic.signing),
				);

				const message = rnd.bytes(rnd.int(200));
				const signature = x.api.sign(xKeys, message);
				expect(y.api.verify(xPublic.signing, message, signature)).toBe(true);
				expect(toHex(y.api.sign(yCopy, message))).toBe(toHex(signature));
				expect(
					y.api.verify(
						xPublic.signing,
						flipBit(rnd, message.length > 0 ? message : Uint8Array.of(0)),
						signature,
					),
				).toBe(false);

				// x seals to a key that lives in y; y opens.
				const yKeys = y.api.generateDeviceKeys();
				const yPublic = y.api.devicePublicKeys(yKeys);
				const plaintext = rnd.bytes(rnd.int(1000));
				const aad = rnd.bytes(rnd.int(60));
				const sealed = await x.api.seal(
					xKeys,
					yPublic.encryption,
					plaintext,
					aad,
				);
				expect(
					toHex(
						await y.api.open(
							yKeys,
							xPublic.encryption,
							sealed.enc,
							sealed.ciphertext,
							aad,
						),
					),
				).toBe(toHex(plaintext));
				// And the copy of x's keys in y can open what y sealed to x.
				const back = await y.api.seal(
					yKeys,
					xPublic.encryption,
					plaintext,
					aad,
				);
				expect(
					toHex(
						await x.api.open(
							xKeys,
							yPublic.encryption,
							back.enc,
							back.ciphertext,
							aad,
						),
					),
				).toBe(toHex(plaintext));
				expect(
					toHex(
						await y.api.open(
							yCopy,
							yPublic.encryption,
							back.enc,
							back.ciphertext,
							aad,
						),
					),
				).toBe(toHex(plaintext));
			}
		});

		test(`${x.name} initiator, ${y.name} responder: CPace over the connect.json inputs`, () => {
			const { encodings: e, codes } = vectors("connect.json");
			const adB = concat(h(e.adBytes), utf8("-responder"));
			const a = x.api.cpaceInitiator({
				password: x.api.connectSecretToPassword(codes[0].parsed.secret),
				sid: h(e.sid),
				ci: h(e.ci),
				ad: h(e.adBytes),
			});
			const b = y.api.cpaceResponder(
				{
					password: y.api.connectSecretToPassword(codes[1].parsed.secret),
					sid: h(e.sid),
					ci: h(e.ci),
					ad: adB,
				},
				a.message,
			);
			const r = a.receive(b.message, b.confirmationTag);
			expect(r.ok).toBe(true);
			if (!r.ok) return;
			expect(toHex(r.peerAd)).toBe(toHex(adB));
			expect(b.verify(r.confirmationTag)).toEqual({
				ok: true,
				peerAd: h(e.adBytes),
			});
		});

		test(`${x.name} initiator, ${y.name} responder: CPace runs`, () => {
			const rnd = new TestRandom(seed ^ 0x04);
			for (let i = 0; i < iterations(6); i++) {
				const digits = String(rnd.int(10000)).padStart(4, "0");
				const sid = rnd.bytes(16 + rnd.int(48));
				const ci = rnd.bytes(rnd.int(40));
				const adA = rnd.bytes(1 + rnd.int(200));
				const adB = rnd.bytes(1 + rnd.int(200));
				const a = x.api.cpaceInitiator({
					password: x.api.connectSecretToPassword(digits),
					sid,
					ci,
					ad: adA,
				});
				const b = y.api.cpaceResponder(
					{ password: y.api.connectSecretToPassword(digits), sid, ci, ad: adB },
					a.message,
				);
				const r = a.receive(b.message, b.confirmationTag);
				expect(r.ok).toBe(true);
				if (!r.ok) return;
				expect(toHex(r.peerAd)).toBe(toHex(adB));
				const v = b.verify(r.confirmationTag);
				expect(v.ok).toBe(true);
				if (!v.ok) return;
				expect(toHex(v.peerAd)).toBe(toHex(adA));

				// A wrong code fails on the initiator, and the responder gets no valid Ta.
				const wrong = String(
					(Number(digits) + 1 + rnd.int(9998)) % 10000,
				).padStart(4, "0");
				const a2 = x.api.cpaceInitiator({
					password: x.api.connectSecretToPassword(digits),
					sid,
					ci,
					ad: adA,
				});
				const b2 = y.api.cpaceResponder(
					{ password: y.api.connectSecretToPassword(wrong), sid, ci, ad: adB },
					a2.message,
				);
				const r2 = a2.receive(b2.message, b2.confirmationTag);
				expect(r2.ok).toBe(false);
				if (r2.ok) return;
				expect(r2.error.code).toBe("CONFIRMATION_FAILED");
			}
		});
	}
});

describe("identical decisions on mutated inputs (fuzz)", () => {
	test("verify: same accept/reject for mutated keys, messages and signatures", () => {
		const rnd = new TestRandom(seed ^ 0x05);
		const edge = vectors("ed25519-edge-cases.json").cases as {
			publicKey: string;
			message: string;
			signature: string;
		}[];
		const signer = keyPair(sequence(7, 32), sequence(8, 32));
		const signerPublic = ts.api.devicePublicKeys(signer.get(ts)).signing;
		let accepted = 0;
		let rejected = 0;

		function addL(s: Uint8Array): Uint8Array {
			const out = s.slice();
			let carry = 0;
			for (let i = 0; i < 32; i++) {
				const sum = (out[i] as number) + (GROUP_ORDER_LE[i] as number) + carry;
				out[i] = sum & 0xff;
				carry = sum >> 8;
			}
			return out;
		}

		for (let i = 0; i < iterations(700); i++) {
			let pk: Uint8Array;
			let msg: Uint8Array;
			let sig: Uint8Array;
			if (rnd.int(3) === 0) {
				const c = rnd.pick(edge);
				pk = h(c.publicKey);
				msg = h(c.message);
				sig = h(c.signature);
			} else {
				pk = signerPublic.slice();
				msg = rnd.bytes(rnd.int(64));
				sig = ts.api.sign(signer.get(ts), msg);
			}
			const mutations = rnd.pick([0, 1, 1, 1, 2]);
			for (let m = 0; m < mutations; m++) {
				switch (rnd.int(12)) {
					case 0:
						pk = flipBit(rnd, pk);
						break;
					case 1:
						sig = flipBit(rnd, sig);
						break;
					case 2:
						msg =
							msg.length > 0 ? flipBit(rnd, msg) : Uint8Array.of(rnd.int(256));
						break;
					case 3:
						pk = h(rnd.pick(SPECIAL_EDWARDS));
						break;
					case 4:
						sig = concat(h(rnd.pick(SPECIAL_EDWARDS)), sig.subarray(32, 64));
						break;
					case 5:
						sig = concat(sig.subarray(0, 32), addL(sig.subarray(32, 64)));
						break;
					case 6:
						sig = concat(sig.subarray(0, 32), new Uint8Array(32));
						break;
					case 7:
						sig = concat(sig.subarray(0, 32), rnd.bytes(32));
						break;
					case 8:
						pk = rnd.bytes(32);
						break;
					case 9:
						sig = concat(rnd.bytes(32), sig.subarray(32, 64));
						break;
					case 10:
						sig = rnd.bool()
							? sig.subarray(0, rnd.int(65))
							: concat(sig, rnd.bytes(1));
						break;
					default:
						pk = rnd.bool()
							? pk.subarray(0, rnd.int(33))
							: concat(pk, rnd.bytes(1));
						break;
				}
			}
			const o = same(
				(impl) => impl.api.verify(pk, msg, sig),
				`verify(${toHex(pk)}, ${toHex(msg)}, ${toHex(sig)})`,
			);
			expect(o.ok).toBe(true);
			if (o.ok && o.value === true) accepted++;
			else rejected++;
		}
		// Both classes must have been reached, or the loop proves nothing.
		expect(accepted).toBeGreaterThan(iterations(700) / 20);
		expect(rejected).toBeGreaterThan(iterations(700) / 4);
	});

	test("verify: every pair of special encodings as A and R", () => {
		const specials = [
			...SPECIAL_EDWARDS,
			...(
				vectors("ed25519-edge-cases.json").cases as {
					publicKey: string;
					signature: string;
				}[]
			).flatMap((c) => [c.publicKey, c.signature.slice(0, 64)]),
		];
		const scalars = [
			new Uint8Array(32),
			Uint8Array.of(1, ...new Uint8Array(31)),
			GROUP_ORDER_LE,
			h("ecd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010"),
			new Uint8Array(32).fill(0xff),
		];
		let accepted = 0;
		for (const a of new Set(specials)) {
			for (const r of new Set(specials)) {
				for (const s of scalars) {
					const o = same(
						(impl) => impl.api.verify(h(a), utf8("m"), concat(h(r), s)),
						`A=${a} R=${r} S=${toHex(s)}`,
					);
					if (o.ok && o.value === true) accepted++;
				}
			}
		}
		// Nothing with a small-order or non-canonical A may ever verify, and the
		// honest keys among the edge cases do not verify a fixed message with
		// these crafted signatures.
		expect(accepted).toBe(0);
	});

	test("open: same result for mutated enc, ciphertext, aad and sender key", async () => {
		const rnd = new TestRandom(seed ^ 0x06);
		const sender = keyPair(sequence(1, 32), sequence(2, 32));
		const recipient = keyPair(sequence(3, 32), sequence(4, 32));
		const senderPublic = ts.api.devicePublicKeys(sender.get(ts)).encryption;
		const recipientPublic = ts.api.devicePublicKeys(
			recipient.get(ts),
		).encryption;
		const tally = new Tally();
		for (let i = 0; i < iterations(300); i++) {
			const plaintext = rnd.bytes(rnd.int(80));
			let aad = rnd.bytes(rnd.int(20));
			const sealed = ts.testing.unsafeSealWithIkmE(
				sender.get(ts),
				recipientPublic,
				plaintext,
				aad,
				utf8(ts.api.HPKE_INFO),
				rnd.bytes(32),
			);
			let enc = sealed.enc;
			let ct = sealed.ciphertext;
			let pkS: Uint8Array = senderPublic;
			switch (rnd.int(12)) {
				case 0:
					break;
				case 1:
					enc = flipBit(rnd, enc);
					break;
				case 2:
					ct = flipBit(rnd, ct);
					break;
				case 3:
					aad = aad.length > 0 ? flipBit(rnd, aad) : Uint8Array.of(1);
					break;
				case 4:
					pkS = flipBit(rnd, pkS);
					break;
				case 5:
					enc = h(rnd.pick(LOW_ORDER_U));
					break;
				case 6:
					pkS = h(rnd.pick(LOW_ORDER_U));
					break;
				case 7:
					enc = rnd.bytes(32);
					break;
				case 8:
					ct = ct.subarray(0, rnd.int(ct.length + 1));
					break;
				case 9:
					ct = concat(ct, rnd.bytes(1 + rnd.int(4)));
					break;
				case 10:
					enc = rnd.bool()
						? enc.subarray(0, rnd.int(32))
						: concat(enc, rnd.bytes(1));
					break;
				default:
					// The top bit of a u-coordinate is ignored (RFC 7748): the DH
					// output is the same, but enc is part of the KEM context.
					enc = enc.slice();
					enc[31] = (enc[31] as number) ^ 0x80;
					break;
			}
			const o = await sameAsync(
				(impl) => impl.api.open(recipient.get(impl), pkS, enc, ct, aad),
				`open(pkS=${toHex(pkS)}, enc=${toHex(enc)}, ct=${toHex(ct)}, aad=${toHex(aad)})`,
			);
			tally.add(o);
		}
		expect(tally.get("ok")).toBeGreaterThan(0);
		expect(tally.get("open_failed")).toBeGreaterThan(iterations(300) / 2);
	});

	test("unwrap: same result for mutated blobs and keys", () => {
		const rnd = new TestRandom(seed ^ 0x07);
		const keys = keyPair(sequence(1, 32), sequence(2, 32));
		const tally = new Tally();
		for (let i = 0; i < iterations(400); i++) {
			let wrappingKey = rnd.bytes(32);
			let blob = ts.testing.unsafeWrapDeviceKeysWithNonce(
				keys.get(ts),
				wrappingKey,
				rnd.bytes(24),
			);
			switch (rnd.int(9)) {
				case 0:
					break;
				case 1:
					blob = flipBit(rnd, blob);
					break;
				case 2:
					blob = blob.subarray(0, rnd.int(blob.length + 1));
					break;
				case 3:
					blob = concat(blob, rnd.bytes(1 + rnd.int(3)));
					break;
				case 4:
					blob = blob.slice();
					blob[0] = rnd.int(256);
					break;
				case 5:
					wrappingKey = flipBit(rnd, wrappingKey);
					break;
				case 6:
					wrappingKey = wrappingKey.subarray(0, rnd.int(32));
					break;
				case 7:
					blob = rnd.bytes(105);
					break;
				default:
					blob = concat(Uint8Array.of(1), rnd.bytes(104));
					break;
			}
			tally.add(
				same(
					(impl) =>
						impl.api.devicePublicKeys(
							impl.api.unwrapDeviceKeys(blob, wrappingKey),
						),
					`unwrap(${toHex(blob)}, ${toHex(wrappingKey)})`,
				),
			);
		}
		for (const code of [
			"ok",
			"unwrap_failed",
			"unsupported_version",
			"invalid_input",
		]) {
			expect(tally.get(code)).toBeGreaterThan(0);
		}
	});

	test("CPace: same decision for mutated messages on both roles", () => {
		const rnd = new TestRandom(seed ^ 0x08);
		const params: CpaceParams = {
			password: utf8("8741"),
			sid: sequence(1, 32),
			ci: utf8("bob#25|initiator:alice|responder:bob"),
			ad: utf8("responder device"),
		};
		// Ristretto255 encodings that need care: the identity, non-canonical field
		// elements, negative field elements, and points that are valid Edwards
		// encodings but not valid ristretto255 encodings.
		const specialPoints = [
			"0000000000000000000000000000000000000000000000000000000000000000",
			"0100000000000000000000000000000000000000000000000000000000000000",
			"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
			"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
			"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
			"0000000000000000000000000000000000000000000000000000000000000080",
			"e2f2ae0a6abc4e71a884a961c500515f58e30b6aa582dd8db6a65945e08d2d76",
			"2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c",
			"2c3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c",
			...SPECIAL_EDWARDS,
		];
		const tally = new Tally();
		for (let i = 0; i < iterations(120); i++) {
			const honest = ts.api.cpaceInitiator({
				...params,
				ad: utf8("initiator device"),
			});
			let message = honest.message;
			switch (rnd.int(12)) {
				case 0:
					break;
				case 1:
					message = flipBit(rnd, message);
					break;
				case 2:
					message = message.subarray(0, rnd.int(message.length + 1));
					break;
				case 3:
					message = concat(message, rnd.bytes(1 + rnd.int(3)));
					break;
				case 4:
					message = lvCat(h(rnd.pick(specialPoints)), utf8("ad"));
					break;
				case 5:
					message = lvCat(rnd.bytes(32), rnd.bytes(1 + rnd.int(50)));
					break;
				case 6:
					message = lvCat(rnd.bytes(rnd.pick([0, 31, 33, 64])), utf8("ad"));
					break;
				case 7:
					message = lvCat(
						message.slice(1, 33),
						rnd.bytes(rnd.pick([0, 1, 127, 128, 4096, 4097])),
					);
					break;
				case 8:
					// Non-minimal or over-long length prefixes.
					message = concat(
						message.subarray(0, 33),
						rnd.pick([
							Uint8Array.of(0x82, 0x00),
							Uint8Array.of(0x80, 0x80, 0x00),
							Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x01),
							Uint8Array.of(0x80),
						]),
						rnd.bytes(2),
					);
					break;
				case 9:
					message = concat(Uint8Array.of(0xa0, 0x00), message.subarray(1));
					break;
				case 10:
					message = rnd.bytes(rnd.int(80));
					break;
				default:
					// Set the top bit of the point (non-canonical).
					message = message.slice();
					message[32] = (message[32] as number) | 0x80;
					break;
			}
			const label = `message ${toHex(message)}`;
			// As MSGa to a responder of each implementation.
			tally.add(
				same(
					(impl) => impl.api.cpaceResponder(params, message).message.length,
					label,
				),
			);
			// As MSGb (with an all-zero tag) to an initiator of each implementation.
			const asInitiator = same((impl) => {
				const r = impl.api
					.cpaceInitiator({ ...params, ad: utf8("x") })
					.receive(message, new Uint8Array(64));
				return r.ok ? "ok" : [r.error.name, r.error.code, r.error.message];
			}, label);
			expect(asInitiator.ok).toBe(true);
			if (asInitiator.ok) {
				expect(asInitiator.value).not.toBe("ok");
			}
		}
		for (const code of ["ok", "INVALID_MESSAGE", "INVALID_POINT"]) {
			expect(tally.get(code)).toBeGreaterThan(0);
		}
	});

	test("CPace: same decision for mutated confirmation tags", () => {
		const rnd = new TestRandom(seed ^ 0x09);
		const params: CpaceParams = {
			password: utf8("0042"),
			sid: sequence(9, 16),
			ci: new Uint8Array(0),
			ad: utf8("a"),
		};
		for (const [x, y] of [
			[ts, rs],
			[rs, ts],
		] as const) {
			for (let i = 0; i < iterations(12); i++) {
				const a = x.api.cpaceInitiator(params);
				const b = y.api.cpaceResponder({ ...params, ad: utf8("b") }, a.message);
				const mutate = (tag: Uint8Array): Uint8Array =>
					rnd.pick([
						() => flipBit(rnd, tag),
						() => tag.subarray(0, rnd.int(64)),
						() => concat(tag, Uint8Array.of(0)),
						() => new Uint8Array(64),
					])();
				if (rnd.bool()) {
					const r = a.receive(b.message, mutate(b.confirmationTag));
					expect(r.ok).toBe(false);
					if (!r.ok) expect(r.error.code).toBe("CONFIRMATION_FAILED");
					expect(a.receive(b.message, b.confirmationTag).ok).toBe(false);
				} else {
					const r = a.receive(b.message, b.confirmationTag);
					expect(r.ok).toBe(true);
					if (!r.ok) return;
					expect(b.verify(mutate(r.confirmationTag))).toEqual({ ok: false });
					expect(b.verify(r.confirmationTag)).toEqual({ ok: false });
				}
			}
		}
	});
});

describe("known divergence from the TypeScript implementation", () => {
	test("randomBytes above 65536: the spec allows up to 1048576, the TypeScript module throws a RangeError", () => {
		// spec/crypto.md section 7 gives 0 <= n <= 1048576. The Rust module follows
		// the spec. The TypeScript module passes the request to @noble/hashes, whose
		// randomBytes refuses more than 65536 bytes with a plain RangeError. This
		// test documents the difference; it is not a behaviour to copy.
		for (const n of [65537, 100_000, 1024 * 1024]) {
			expect(rs.api.randomBytes(n).length).toBe(n);
			let caught: unknown;
			try {
				ts.api.randomBytes(n);
			} catch (e) {
				caught = e;
			}
			expect(caught).toBeInstanceOf(RangeError);
			expect(caught).not.toBeInstanceOf(ts.api.CryptoError);
		}
	});
});
