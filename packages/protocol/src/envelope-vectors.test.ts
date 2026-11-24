import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CborError, decodeCanonical, encodeCanonical } from "./cbor.ts";
import { parseEnvelopeHeader } from "./envelope.ts";
import {
	buildEnvelopeVectors,
	type EnvelopeVectors,
	fixedDevices,
	fromHex,
	openOutcome,
	toHex,
} from "./envelope-vectors.ts";

const path = new URL(
	"../../../spec/test-vectors/envelopes.json",
	import.meta.url,
);
const file = JSON.parse(readFileSync(path, "utf8")) as EnvelopeVectors;

interface EnvelopeCase {
	name: string;
	header: Record<string, unknown>;
	envelopeHex: string;
	enc: string;
	ciphertext: string;
	expect: string;
}
const envelopes = file.envelopes as unknown as EnvelopeCase[];

/** JSON value with {"$hex": ...} for byte strings -> CBOR data model value. */
function fromJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(fromJson);
	if (value !== null && typeof value === "object") {
		const o = value as Record<string, unknown>;
		if (typeof o.$hex === "string" && Object.keys(o).length === 1) {
			return fromHex(o.$hex);
		}
		return Object.fromEntries(
			Object.entries(o).map(([k, v]) => [k, fromJson(v)]),
		);
	}
	return value;
}

describe("spec/test-vectors/envelopes.json", () => {
	test("is reproduced byte-exactly from the inputs", async () => {
		const rebuilt = await buildEnvelopeVectors();
		expect(`${JSON.stringify(rebuilt, null, "\t")}\n`).toBe(
			readFileSync(path, "utf8"),
		);
	});

	test("only test-only code imports the unsafe crypto helpers", async () => {
		const dir = new URL("./", import.meta.url).pathname;
		const allowed = new Set(["envelope-vectors.ts"]);
		for await (const file of new Bun.Glob("**/*.ts").scan(dir)) {
			const text = await Bun.file(`${dir}${file}`).text();
			if (file.endsWith(".test.ts") || allowed.has(file)) continue;
			expect([file, /crypto\/testing|unsafe[A-Z]/.test(text)]).toEqual([
				file,
				false,
			]);
			expect([file, /envelope-vectors/.test(text)]).toEqual([file, false]);
		}
	});

	test("device keys match crypto.json", () => {
		const crypto = JSON.parse(
			readFileSync(
				new URL("../../../spec/test-vectors/crypto.json", import.meta.url),
				"utf8",
			),
		) as { deviceKeys: { name: string; signingPublicKey: string }[] };
		const devices = fixedDevices();
		for (const k of crypto.deviceKeys) {
			const d = devices[k.name as "alice" | "bob"];
			expect(toHex(d.signingPublicKey)).toBe(k.signingPublicKey);
		}
	});

	test("envelopes open (or fail) as expected", async () => {
		const devices = fixedDevices();
		for (const e of envelopes) {
			const bytes = fromHex(e.envelopeHex);
			expect([e.name, await openOutcome(bytes, devices)]).toEqual([
				e.name,
				e.expect,
			]);
			expect(parseEnvelopeHeader(bytes)).toEqual(e.header as never);
		}
	});

	test("tampered envelopes are rejected with the expected reason", async () => {
		const devices = fixedDevices();
		const tampered = file.tampered as {
			name: string;
			envelopeHex: string;
			expect: string;
		}[];
		expect(tampered.length).toBeGreaterThan(5);
		for (const t of tampered) {
			expect([
				t.name,
				await openOutcome(fromHex(t.envelopeHex), devices),
			]).toEqual([t.name, t.expect]);
		}
	});

	test("CBOR vectors", () => {
		const cbor = file.cbor as {
			valid: { name: string; value: unknown; hex: string }[];
			invalid: { name: string; hex: string }[];
		};
		for (const v of cbor.valid) {
			const value = fromJson(v.value);
			expect([v.name, toHex(encodeCanonical(value))]).toEqual([v.name, v.hex]);
			expect(decodeCanonical(fromHex(v.hex))).toEqual(value as never);
		}
		for (const c of cbor.invalid) {
			expect(() => decodeCanonical(fromHex(c.hex))).toThrow(CborError);
		}
	});
});
