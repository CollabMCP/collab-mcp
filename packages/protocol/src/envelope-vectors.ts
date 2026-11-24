/**
 * Test-only: builds spec/test-vectors/envelopes.json. Not exported from
 * index.ts. See spec/envelopes.md section 12.
 *
 * Fully deterministic: the HPKE ephemeral key of each case is derived from a
 * fixed `ikmE` with the test-only `@collab-mcp/crypto/testing` helper, so
 * every field (including enc and ciphertext) is a function of the inputs.
 * That subpath must only be imported by test-only code like this module.
 */
import {
	type DeviceKeys,
	deviceIdFromSigningKey,
	devicePublicKeys,
	HPKE_INFO,
	sign,
	unwrapDeviceKeys,
} from "@collab-mcp/crypto";
import { unsafeSealWithIkmE } from "@collab-mcp/crypto/testing";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeCanonical, encodeCanonical } from "./cbor.ts";
import type { DeliveryClass } from "./delivery.ts";
import {
	buildEnvelopeHeader,
	ENVELOPE_SIGNATURE_DOMAIN,
	ENVELOPE_V1,
	type EnvelopeErrorReason,
	encodeEnvelopeHeader,
	envelopeSignatureInput,
	MAX_ENVELOPE_BYTES,
	MAX_HEADER_BYTES,
	openEnvelope,
} from "./envelope.ts";
import { type ItemPayload, MAX_INLINE_PAYLOAD_BYTES } from "./payloads.ts";

export function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const b of bytes) out += b.toString(16).padStart(2, "0");
	return out;
}

export function fromHex(hex: string): Uint8Array {
	if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
		throw new Error("invalid hex");
	}
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
	}
	return out;
}

/** Bytes start, start+1, ... (mod 256), as in the crypto vectors. */
function sequence(start: number, length: number): Uint8Array {
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) out[i] = (start + i) & 0xff;
	return out;
}

/**
 * Builds a DeviceKeys handle from fixed secrets through the public API only:
 * the secrets are wrapped in the documented storage format (spec/crypto.md
 * section 5) and unwrapped with `unwrapDeviceKeys`.
 */
export function fixedDeviceKeys(
	signingSeed: Uint8Array,
	encryptionSecret: Uint8Array,
): DeviceKeys {
	const wrappingKey = sequence(0xe0, 32);
	const nonce = sequence(0x10, 24);
	const aad = new Uint8Array([
		...new TextEncoder().encode("collab-mcp/v1/wrapped-device-keys"),
		0x01,
	]);
	const aeadKey = hkdf(
		sha256,
		wrappingKey,
		new Uint8Array(0),
		new TextEncoder().encode("collab-mcp/v1/wrap-key"),
		32,
	);
	const plaintext = new Uint8Array([...signingSeed, ...encryptionSecret]);
	const ct = xchacha20poly1305(aeadKey, nonce, aad).encrypt(plaintext);
	return unwrapDeviceKeys(new Uint8Array([0x01, ...nonce, ...ct]), wrappingKey);
}

interface FixedDevice {
	name: string;
	signingSeed: Uint8Array;
	encryptionSecret: Uint8Array;
	keys: DeviceKeys;
	deviceId: string;
	signingPublicKey: Uint8Array;
	encryptionPublicKey: Uint8Array;
}

function device(name: string, sigStart: number, encStart: number): FixedDevice {
	const signingSeed = sequence(sigStart, 32);
	const encryptionSecret = sequence(encStart, 32);
	const keys = fixedDeviceKeys(signingSeed, encryptionSecret);
	const pub = devicePublicKeys(keys);
	return {
		name,
		signingSeed,
		encryptionSecret,
		keys,
		deviceId: deviceIdFromSigningKey(pub.signing),
		signingPublicKey: pub.signing,
		encryptionPublicKey: pub.encryption,
	};
}

/** Fixed devices; alice and bob use the same secrets as crypto.json. */
export function fixedDevices(): Record<"alice" | "bob" | "carol", FixedDevice> {
	return {
		alice: device("alice", 0x00, 0x20),
		bob: device("bob", 0x40, 0x60),
		carol: device("carol", 0x90, 0xb0),
	};
}

const THREAD_ID = "01900000-0000-7000-8000-000000000001";
const TASK_ID = "01900000-0000-7000-8000-000000000002";
const CREATED_MS = 1_750_000_000_000;

interface CaseSpec {
	name: string;
	itemId: string;
	deliveryClass: DeliveryClass;
	payload: ItemPayload;
	/** Raw header field overrides applied after building (signed anyway). */
	headerOverrides?: Record<string, unknown>;
	expect: "ok" | EnvelopeErrorReason;
}

function caseSpecs(): CaseSpec[] {
	const item = (n: number) =>
		`01900000-0001-7000-8000-${n.toString(16).padStart(12, "0")}`;
	return [
		{
			name: "message",
			itemId: item(1),
			deliveryClass: "durable",
			payload: { kind: "message", threadId: THREAD_ID, text: "hello bob" },
			expect: "ok",
		},
		{
			name: "task_request_with_deadlines",
			itemId: item(2),
			deliveryClass: "live_only",
			payload: {
				kind: "task_request",
				taskId: TASK_ID,
				threadId: THREAD_ID,
				title: "Run tests",
				instructions: "Please run bun test and report.",
				deliveryClass: "live_only",
				deadlines: { claimMs: 30_000, overallMs: 3_600_000 },
			},
			expect: "ok",
		},
		{
			name: "task_result",
			itemId: item(3),
			deliveryClass: "durable",
			payload: {
				kind: "task_result",
				taskId: TASK_ID,
				status: "completed",
				output: "all 42 tests passed",
			},
			expect: "ok",
		},
		{
			name: "signed_kind_mismatch",
			itemId: item(4),
			deliveryClass: "durable",
			payload: { kind: "task_progress", taskId: TASK_ID, note: "50%" },
			headerOverrides: { kind: "result" },
			expect: "header_mismatch",
		},
		{
			name: "signed_task_id_mismatch",
			itemId: item(5),
			deliveryClass: "durable",
			payload: { kind: "task_cancel", taskId: TASK_ID },
			headerOverrides: { taskId: "01900000-0000-7000-8000-0000000000ff" },
			expect: "header_mismatch",
		},
		{
			// No payload deadlines: the header still carries the empty map.
			name: "task_request_without_deadlines",
			itemId: item(6),
			deliveryClass: "durable",
			payload: {
				kind: "task_request",
				taskId: TASK_ID,
				threadId: THREAD_ID,
				title: "Run tests",
				instructions: "Please run bun test and report.",
				deliveryClass: "durable",
			},
			expect: "ok",
		},
		{
			name: "signed_task_request_missing_header_deadlines",
			itemId: item(7),
			deliveryClass: "durable",
			payload: {
				kind: "task_request",
				taskId: TASK_ID,
				threadId: THREAD_ID,
				title: "Run tests",
				instructions: "Please run bun test and report.",
				deliveryClass: "durable",
			},
			headerOverrides: { deadlines: undefined },
			expect: "header_mismatch",
		},
		{
			name: "signed_deadlines_on_task_cancel",
			itemId: item(8),
			deliveryClass: "durable",
			payload: { kind: "task_cancel", taskId: TASK_ID },
			headerOverrides: { deadlines: {} },
			expect: "header_mismatch",
		},
		{
			name: "receipt",
			itemId: item(9),
			deliveryClass: "durable",
			payload: {
				kind: "receipt",
				state: "read",
				itemIds: [item(1)],
			},
			expect: "ok",
		},
		{
			// The signal's taskId stays in the encrypted payload.
			name: "signal",
			itemId: item(10),
			deliveryClass: "live_only",
			payload: {
				kind: "signal",
				data: { type: "myapp.seen", body: '{"id":23,"kind":"seen"}' },
				threadId: THREAD_ID,
				replyTo: item(1),
				taskId: TASK_ID,
			},
			expect: "ok",
		},
		{
			name: "message_with_data",
			itemId: item(11),
			deliveryClass: "durable",
			payload: {
				kind: "message",
				threadId: THREAD_ID,
				text: "slot proposal attached",
				data: { type: "myapp.calendar_slot", body: '{"start":1.5}' },
			},
			expect: "ok",
		},
		{
			name: "signed_signal_as_message",
			itemId: item(12),
			deliveryClass: "durable",
			payload: { kind: "signal", data: { type: "myapp.seen" } },
			headerOverrides: { kind: "message" },
			expect: "header_mismatch",
		},
	];
}

interface Tamper {
	name: string;
	expect: EnvelopeErrorReason;
	apply: (parts: Parts) => Uint8Array;
}

interface Parts {
	header: Record<string, unknown>;
	headerBytes: Uint8Array;
	enc: Uint8Array;
	ciphertext: Uint8Array;
	signature: Uint8Array;
}

function flipLast(bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(bytes);
	out[out.length - 1] = (out[out.length - 1] as number) ^ 0x01;
	return out;
}

function envelopeOf(p: Parts, headerBytes = p.headerBytes): Uint8Array {
	return encodeCanonical([
		ENVELOPE_V1,
		headerBytes,
		p.enc,
		p.ciphertext,
		p.signature,
	]);
}

function tampers(carolId: string): Tamper[] {
	const withHeader = (field: string, value: unknown) => (p: Parts) =>
		envelopeOf(p, encodeCanonical({ ...p.header, [field]: value }));
	return [
		{
			name: "header_from_changed",
			expect: "wrong_sender",
			apply: withHeader("from", carolId),
		},
		{
			name: "header_to_changed",
			expect: "wrong_recipient",
			apply: withHeader("to", carolId),
		},
		{
			name: "header_item_id_changed",
			expect: "bad_signature",
			apply: withHeader("itemId", "01900000-0001-7000-8000-0000000000aa"),
		},
		{
			name: "header_created_changed",
			expect: "bad_signature",
			apply: withHeader("createdMs", CREATED_MS + 1),
		},
		{
			name: "header_delivery_class_changed",
			expect: "bad_signature",
			apply: withHeader("deliveryClass", "live_only"),
		},
		{
			name: "enc_changed",
			expect: "bad_signature",
			apply: (p) => envelopeOf({ ...p, enc: flipLast(p.enc) }),
		},
		{
			name: "ciphertext_changed",
			expect: "bad_signature",
			apply: (p) => envelopeOf({ ...p, ciphertext: flipLast(p.ciphertext) }),
		},
		{
			name: "signature_changed",
			expect: "bad_signature",
			apply: (p) => envelopeOf({ ...p, signature: flipLast(p.signature) }),
		},
		{
			name: "unsupported_version",
			expect: "unsupported_version",
			apply: (p) =>
				encodeCanonical([2, p.headerBytes, p.enc, p.ciphertext, p.signature]),
		},
		{
			name: "non_canonical_version",
			expect: "malformed",
			apply: (p) => {
				// Replace the 1-byte version 0x01 with the non-shortest 0x18 0x01.
				const e = envelopeOf(p);
				return new Uint8Array([e[0] as number, 0x18, 0x01, ...e.subarray(2)]);
			},
		},
		{
			name: "truncated",
			expect: "malformed",
			apply: (p) => envelopeOf(p).subarray(0, 40),
		},
	];
}

async function buildCase(
	spec: CaseSpec,
	devices: ReturnType<typeof fixedDevices>,
	ikmE: Uint8Array,
): Promise<{ vector: Record<string, unknown>; parts: Parts }> {
	const { alice, bob } = devices;
	const built = buildEnvelopeHeader({
		senderDeviceId: alice.deviceId,
		recipientDeviceId: bob.deviceId,
		payload: spec.payload,
		deliveryClass: spec.deliveryClass,
		itemId: spec.itemId,
		now: CREATED_MS,
	});
	const header: Record<string, unknown> = {
		...built,
		...spec.headerOverrides,
	};
	const headerBytes = encodeEnvelopeHeader(header as typeof built);
	const plaintext = encodeCanonical(spec.payload);
	const { enc, ciphertext } = unsafeSealWithIkmE(
		alice.keys,
		bob.encryptionPublicKey,
		plaintext,
		headerBytes,
		new TextEncoder().encode(HPKE_INFO),
		ikmE,
	);
	const signatureInput = envelopeSignatureInput(headerBytes, enc, ciphertext);
	const signature = sign(alice.keys, signatureInput);
	const parts: Parts = { header, headerBytes, enc, ciphertext, signature };
	const envelope = envelopeOf(parts);
	return {
		parts,
		vector: {
			name: spec.name,
			sender: "alice",
			recipient: "bob",
			itemId: spec.itemId,
			createdMs: CREATED_MS,
			deliveryClass: spec.deliveryClass,
			payload: spec.payload,
			ikmE: toHex(ikmE),
			header,
			headerHex: toHex(headerBytes),
			plaintextHex: toHex(plaintext),
			enc: toHex(enc),
			ciphertext: toHex(ciphertext),
			signatureInputHex: toHex(signatureInput),
			signature: toHex(signature),
			envelopeHex: toHex(envelope),
			expect: spec.expect,
		},
	};
}

/** Outcome of opening `bytes` as bob from alice: "ok" or the error reason. */
export async function openOutcome(
	bytes: Uint8Array,
	devices: ReturnType<typeof fixedDevices>,
): Promise<string> {
	const { alice, bob } = devices;
	try {
		await openEnvelope({
			bytes,
			recipientKeys: bob.keys,
			recipientDeviceId: bob.deviceId,
			senderSigningPublicKey: alice.signingPublicKey,
			senderEncryptionPublicKey: alice.encryptionPublicKey,
		});
		return "ok";
	} catch (error) {
		const reason = (error as { reason?: unknown }).reason;
		return typeof reason === "string" ? reason : "unexpected";
	}
}

/** Canonical CBOR codec vectors (value as JSON, bytes as {"$hex": ...}). */
function cborVectors(): Record<string, unknown> {
	const valid: { name: string; value: unknown; hex: string }[] = [];
	const add = (name: string, value: unknown, json: unknown = value) =>
		valid.push({ name, value: json, hex: toHex(encodeCanonical(value)) });
	add("uint_0", 0);
	add("uint_23", 23);
	add("uint_24", 24);
	add("uint_65536", 65536);
	add("uint_max_safe", Number.MAX_SAFE_INTEGER);
	add("negint_minus_1", -1);
	add("negint_minus_25", -25);
	add("text", "collab");
	add(
		"text_utf8",
		`gr${String.fromCharCode(0xfc, 0xdf)}e ${String.fromCodePoint(0x1f600)}`,
	);
	add("bytes", new Uint8Array([1, 2, 3]), { $hex: "010203" });
	add("array", [1, [2, 3], []]);
	add("bool_null", [true, false, null]);
	add("map_sorted_bytewise", { b: 1, aa: 2, a: 3, "": 4 });
	let nested: unknown = 0;
	for (let i = 0; i < 32; i++) nested = [nested];
	add("nesting_32_levels", nested);
	// n + 1 items in n + 2 bytes; 72 is the largest n within the item limit.
	add("array_72_zeros", new Array<number>(72).fill(0));
	for (const v of valid) {
		// Self-check: every valid vector decodes.
		decodeCanonical(fromHex(v.hex));
	}
	const invalid = [
		{ name: "empty", hex: "" },
		{ name: "trailing_bytes", hex: "0000" },
		{ name: "non_shortest_uint", hex: "1817" },
		{ name: "non_shortest_length", hex: "780161" },
		{ name: "indefinite_array", hex: "9f01ff" },
		{ name: "indefinite_text", hex: "7f6161ff" },
		{ name: "unsorted_map_keys", hex: "a2616201616101" },
		{ name: "longer_key_first", hex: "a262616101616202" },
		{ name: "duplicate_map_key", hex: "a2616101616102" },
		{ name: "non_text_map_key", hex: "a10101" },
		{ name: "float16_integral", hex: "f93c00" },
		{ name: "float64", hex: "fb3ff8000000000000" },
		{ name: "undefined", hex: "f7" },
		{ name: "simple_value", hex: "f0" },
		{ name: "tag", hex: "c11a514b67b0" },
		{ name: "bigint", hex: "1b0020000000000000" },
		{ name: "invalid_utf8", hex: "62c328" },
		{ name: "proto_key", hex: "a1695f5f70726f746f5f5f01" },
		{ name: "nesting_33_levels", hex: `${"81".repeat(33)}00` },
		{ name: "utf8_surrogate", hex: "63eda080" },
		{ name: "overlong_utf8", hex: "62c0af" },
		{ name: "negint_minus_2_pow_53", hex: "3b001fffffffffffff" },
		{ name: "nan", hex: "f97e00" },
		{ name: "negative_zero", hex: "f98000" },
		{ name: "array_73_zeros_item_limit", hex: `9849${"00".repeat(73)}` },
		{ name: "length_beyond_input", hex: "5affffffff00" },
		{ name: "count_beyond_input", hex: "9b000000010000000000" },
	];
	for (const c of invalid) {
		let rejected = false;
		try {
			decodeCanonical(fromHex(c.hex));
		} catch {
			rejected = true;
		}
		if (!rejected) throw new Error(`cbor vector ${c.name} was accepted`);
	}
	return { valid, invalid };
}

export interface EnvelopeVectors {
	description: string;
	version: number;
	constants: Record<string, unknown>;
	devices: Record<string, unknown>[];
	cbor: Record<string, unknown>;
	envelopes: Record<string, unknown>[];
	tampered: Record<string, unknown>[];
}

/**
 * Builds the vector file content. Deterministic: the same code always
 * produces the same bytes.
 */
export async function buildEnvelopeVectors(): Promise<EnvelopeVectors> {
	const devices = fixedDevices();
	const envelopes: Record<string, unknown>[] = [];
	let first: Parts | undefined;
	for (const [index, spec] of caseSpecs().entries()) {
		// Distinct fixed ephemeral key material per case.
		const ikmE = sequence(0xc0 + index, 32);
		const { vector, parts } = await buildCase(spec, devices, ikmE);
		const outcome = await openOutcome(
			fromHex(vector.envelopeHex as string),
			devices,
		);
		if (outcome !== spec.expect) {
			throw new Error(
				`vector ${spec.name}: expected ${spec.expect}, got ${outcome}`,
			);
		}
		first ??= parts;
		envelopes.push(vector);
	}
	if (first === undefined) throw new Error("no cases");
	const tampered: Record<string, unknown>[] = [];
	for (const t of tampers(devices.carol.deviceId)) {
		const bytes = t.apply(first);
		const outcome = await openOutcome(bytes, devices);
		if (outcome !== t.expect) {
			throw new Error(`tamper ${t.name}: expected ${t.expect}, got ${outcome}`);
		}
		tampered.push({
			name: t.name,
			base: "message",
			envelopeHex: toHex(bytes),
			expect: t.expect,
		});
	}
	return {
		description:
			"collab-mcp envelope v1 test vectors. All byte strings are lowercase hex. Generated by packages/protocol/src/envelope-vectors.ts; see spec/envelopes.md. Every field is a deterministic function of the inputs; the HPKE ephemeral key of each envelope is DeriveKeyPair(ikmE) (RFC 9180 7.1.3).",
		version: 1,
		constants: {
			envelopeVersion: ENVELOPE_V1,
			signatureDomain: ENVELOPE_SIGNATURE_DOMAIN,
			maxPayloadBytes: MAX_INLINE_PAYLOAD_BYTES,
			maxHeaderBytes: MAX_HEADER_BYTES,
			maxEnvelopeBytes: MAX_ENVELOPE_BYTES,
		},
		devices: Object.values(devices).map((d) => ({
			name: d.name,
			signingSeed: toHex(d.signingSeed),
			encryptionSecret: toHex(d.encryptionSecret),
			signingPublicKey: toHex(d.signingPublicKey),
			encryptionPublicKey: toHex(d.encryptionPublicKey),
			deviceId: d.deviceId,
		})),
		cbor: cborVectors(),
		envelopes,
		tampered,
	};
}
