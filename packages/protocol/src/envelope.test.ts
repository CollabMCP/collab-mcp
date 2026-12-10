import { describe, expect, test } from "bun:test";
import {
	type DeviceKeys,
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
	seal,
	sign,
} from "@collabmcp/crypto";
import { decodeCanonical, encodeCanonical } from "./cbor.ts";
import {
	decodeEnvelope,
	ENVELOPE_V1,
	EnvelopeError,
	type EnvelopeErrorReason,
	type EnvelopeHeader,
	envelopeKindForPayloadKind,
	envelopeSignatureInput,
	MAX_ENVELOPE_BYTES,
	openEnvelope,
	parseEnvelopeHeader,
	sealEnvelope,
	verifyEnvelopeSignature,
} from "./envelope.ts";
import { newId } from "./ids.ts";
import {
	ITEM_PAYLOAD_KINDS,
	type ItemPayload,
	isSupportedPayloadKind,
	MAX_INLINE_PAYLOAD_BYTES,
	MAX_MESSAGE_TEXT_BYTES,
} from "./payloads.ts";
import { MemoryReplayGuard } from "./replay.ts";

interface Device {
	keys: DeviceKeys;
	id: string;
	signing: Uint8Array;
	encryption: Uint8Array;
}

function newDevice(): Device {
	const keys = generateDeviceKeys();
	const pub = devicePublicKeys(keys);
	return {
		keys,
		id: deviceIdFromSigningKey(pub.signing),
		signing: pub.signing,
		encryption: pub.encryption,
	};
}

const alice = newDevice();
const bob = newDevice();
const carol = newDevice();

const threadId = newId();
const taskId = newId();

const samples: Record<string, ItemPayload> = {
	message: {
		kind: "message",
		threadId,
		text: "hello bob \u{1f600}",
		hints: {
			projectName: "collab",
			filePaths: ["src/a.ts"],
			topic: "release of the api",
		},
	},
	task_request: {
		kind: "task_request",
		taskId,
		threadId,
		title: "Run tests",
		instructions: "Please run bun test",
		hints: { topic: "test suite" },
		deliveryClass: "live_only",
		deadlines: { claimMs: 30_000, overallMs: 3_600_000 },
	},
	task_progress: { kind: "task_progress", taskId, note: "50%" },
	task_input_request: {
		kind: "task_input_request",
		taskId,
		question: "Which branch?",
	},
	task_input_answer: { kind: "task_input_answer", taskId, answer: "main" },
	task_result: {
		kind: "task_result",
		taskId,
		status: "completed",
		output: "all tests passed",
		filePending: { name: "report.txt", size: 12_345_678 },
	},
	task_declined: { kind: "task_declined", taskId, reason: "not allowed" },
	task_cancel: { kind: "task_cancel", taskId },
	receipt: { kind: "receipt", state: "read", itemIds: [newId(), newId()] },
	signal: {
		kind: "signal",
		data: { type: "myapp.calendar_slot", body: '{"from":1.5,"ok":true}' },
		threadId,
		taskId,
	},
	group_invite: {
		kind: "group_invite",
		groupId: threadId,
		groupName: "Tech",
		personId: "0123456789abcdef0123456789abcdef",
		memberCount: 2,
		byAdmin: true,
		memberHandles: ["alice"],
	},
	group_join: {
		kind: "group_join",
		groupId: threadId,
		replyTo: newId(),
		keyPackage: "AAEC",
	},
};

function deliveryClassFor(payload: ItemPayload) {
	return payload.kind === "task_request" ? payload.deliveryClass : "durable";
}

function sealFor(
	payload: ItemPayload,
	from: Device = alice,
	to: Device = bob,
	extra: { itemId?: string; now?: number } = {},
): Promise<Uint8Array> {
	return sealEnvelope({
		senderKeys: from.keys,
		senderDeviceId: from.id,
		recipientDeviceId: to.id,
		recipientEncryptionPublicKey: to.encryption,
		payload,
		deliveryClass: deliveryClassFor(payload),
		...extra,
	});
}

function openAs(
	bytes: Uint8Array,
	to: Device = bob,
	from: Device = alice,
	extra: Partial<Parameters<typeof openEnvelope>[0]> = {},
) {
	return openEnvelope({
		bytes,
		recipientKeys: to.keys,
		recipientDeviceId: to.id,
		senderSigningPublicKey: from.signing,
		senderEncryptionPublicKey: from.encryption,
		...extra,
	});
}

async function reasonOf(
	promise: Promise<unknown> | (() => unknown),
): Promise<EnvelopeErrorReason> {
	try {
		await (typeof promise === "function" ? promise() : promise);
	} catch (error) {
		expect(error).toBeInstanceOf(EnvelopeError);
		return (error as EnvelopeError).reason;
	}
	throw new Error("expected an EnvelopeError");
}

interface Parts {
	header: Record<string, unknown>;
	headerBytes: Uint8Array;
	enc: Uint8Array;
	ciphertext: Uint8Array;
	signature: Uint8Array;
}

function split(bytes: Uint8Array): Parts {
	const d = decodeEnvelope(bytes);
	return {
		header: { ...d.header },
		headerBytes: d.headerBytes,
		enc: d.enc,
		ciphertext: d.ciphertext,
		signature: d.signature,
	};
}

function join(p: Parts, v: number = ENVELOPE_V1): Uint8Array {
	return encodeCanonical([v, p.headerBytes, p.enc, p.ciphertext, p.signature]);
}

function flip(bytes: Uint8Array, index = bytes.length - 1): Uint8Array {
	const out = new Uint8Array(bytes);
	out[index] = (out[index] as number) ^ 0x01;
	return out;
}

/**
 * Builds a correctly signed and encrypted envelope with an arbitrary header and
 * plaintext (simulates a buggy or malicious sender that holds its own keys).
 */
async function craft(
	header: Record<string, unknown>,
	plaintext: Uint8Array,
	options: {
		from?: Device;
		to?: Device;
		signer?: Device;
		aad?: Uint8Array;
	} = {},
): Promise<Uint8Array> {
	const from = options.from ?? alice;
	const to = options.to ?? bob;
	const headerBytes = encodeCanonical(header);
	const sealed = await seal(
		from.keys,
		to.encryption,
		plaintext,
		options.aad ?? headerBytes,
	);
	const signature = sign(
		(options.signer ?? from).keys,
		envelopeSignatureInput(headerBytes, sealed.enc, sealed.ciphertext),
	);
	return encodeCanonical([
		ENVELOPE_V1,
		headerBytes,
		sealed.enc,
		sealed.ciphertext,
		signature,
	]);
}

function baseHeader(payload: ItemPayload): Record<string, unknown> {
	const h: Record<string, unknown> = {
		v: 1,
		from: alice.id,
		to: bob.id,
		itemId: newId(),
		createdMs: Date.now(),
		kind: envelopeKindForPayloadKind(payload.kind),
		deliveryClass: deliveryClassFor(payload),
	};
	if (payload.kind.startsWith("task_") && "taskId" in payload) {
		h.taskId = payload.taskId;
	}
	if (payload.kind === "task_request") h.deadlines = payload.deadlines ?? {};
	return h;
}

describe("round trip", () => {
	test("samples cover every supported payload kind", () => {
		const supported = ITEM_PAYLOAD_KINDS.filter(isSupportedPayloadKind);
		expect(Object.keys(samples).sort()).toEqual([...supported].sort());
	});

	for (const [kind, payload] of Object.entries(samples)) {
		test(kind, async () => {
			const itemId = newId();
			const bytes = await sealFor(payload, alice, bob, { itemId, now: 1234 });
			expect(bytes.length).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
			const opened = await openAs(bytes);
			expect(opened.payload).toEqual(payload);
			const expected: Record<string, unknown> = {
				v: 1,
				from: alice.id,
				to: bob.id,
				itemId,
				createdMs: 1234,
				kind: envelopeKindForPayloadKind(kind),
				deliveryClass: deliveryClassFor(payload),
			};
			if (payload.kind.startsWith("task_")) expected.taskId = taskId;
			if (payload.kind === "task_request") {
				expected.deadlines = payload.deadlines ?? {};
			}
			expect(opened.header).toEqual(expected as EnvelopeHeader);
			expect(parseEnvelopeHeader(bytes)).toEqual(opened.header);
		});
	}

	test("server kinds", () => {
		expect(envelopeKindForPayloadKind("message")).toBe("message");
		expect(envelopeKindForPayloadKind("task_result")).toBe("result");
		for (const k of [
			"task_request",
			"task_progress",
			"task_input_request",
			"task_input_answer",
			"task_declined",
			"task_cancel",
		]) {
			expect(envelopeKindForPayloadKind(k)).toBe("task_event");
		}
		expect(envelopeKindForPayloadKind("file_transfer")).toBeUndefined();
		expect(envelopeKindForPayloadKind("bogus")).toBeUndefined();
	});

	test("defaults itemId and created time", async () => {
		const before = Date.now();
		const header = parseEnvelopeHeader(
			await sealFor(samples.message as ItemPayload),
		);
		expect(header.createdMs).toBeGreaterThanOrEqual(before);
		expect(header.createdMs).toBeLessThanOrEqual(Date.now());
		expect(header.itemId).toMatch(/^[0-9a-f-]{36}$/);
	});

	test("live_only messages carry their delivery class", async () => {
		const bytes = await sealEnvelope({
			senderKeys: alice.keys,
			senderDeviceId: alice.id,
			recipientDeviceId: bob.id,
			recipientEncryptionPublicKey: bob.encryption,
			payload: samples.message as ItemPayload,
			deliveryClass: "live_only",
		});
		expect(parseEnvelopeHeader(bytes).deliveryClass).toBe("live_only");
	});

	test("explicit undefined optional fields are dropped", async () => {
		const payload = {
			kind: "message",
			threadId,
			text: "x",
			replyTo: undefined,
		} as unknown as ItemPayload;
		const opened = await openAs(await sealFor(payload));
		expect(Object.keys(opened.payload)).not.toContain("replyTo");
	});
});

describe("seal rejects", () => {
	test("invalid payloads", async () => {
		const bad = { kind: "message", threadId, text: "" } as ItemPayload;
		expect(await reasonOf(sealFor(bad))).toBe("invalid_payload");
		const extra = { ...samples.message, x: 1 } as unknown as ItemPayload;
		expect(await reasonOf(sealFor(extra))).toBe("invalid_payload");
	});

	test("unsupported payload kinds", async () => {
		const ft = {
			kind: "file_transfer",
			transferId: newId(),
			name: "a.bin",
			size: 1,
		} as unknown as ItemPayload;
		expect(await reasonOf(sealFor(ft))).toBe("invalid_payload");
	});

	test("a deliveryClass different from the task request's", async () => {
		const reason = await reasonOf(
			sealEnvelope({
				senderKeys: alice.keys,
				senderDeviceId: alice.id,
				recipientDeviceId: bob.id,
				recipientEncryptionPublicKey: bob.encryption,
				payload: samples.task_request as ItemPayload,
				deliveryClass: "durable",
			}),
		);
		expect(reason).toBe("invalid_argument");
	});

	test("a senderDeviceId that does not match the keys", async () => {
		const reason = await reasonOf(
			sealEnvelope({
				senderKeys: alice.keys,
				senderDeviceId: carol.id,
				recipientDeviceId: bob.id,
				recipientEncryptionPublicKey: bob.encryption,
				payload: samples.message as ItemPayload,
				deliveryClass: "durable",
			}),
		);
		expect(reason).toBe("invalid_argument");
	});

	test("invalid recipient, itemId, timestamp or key", async () => {
		const base = {
			senderKeys: alice.keys,
			senderDeviceId: alice.id,
			recipientDeviceId: bob.id,
			recipientEncryptionPublicKey: bob.encryption,
			payload: samples.message as ItemPayload,
			deliveryClass: "durable" as const,
		};
		for (const override of [
			{ recipientDeviceId: "not-a-device" },
			{ itemId: "not-a-uuid" },
			{ now: -1 },
			{ now: 1.5 },
			{ recipientEncryptionPublicKey: new Uint8Array(31) },
			{ recipientEncryptionPublicKey: new Uint8Array(32) },
			{ deliveryClass: "sometimes" as "durable" },
		]) {
			expect(await reasonOf(sealEnvelope({ ...base, ...override }))).toBe(
				"invalid_argument",
			);
		}
	});

	test("a maximal message fits the inline limit", async () => {
		const payload: ItemPayload = {
			kind: "message",
			threadId,
			text: "a".repeat(MAX_MESSAGE_TEXT_BYTES),
		};
		const bytes = await sealFor(payload);
		expect(bytes.length).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
		expect((await openAs(bytes)).payload).toEqual(payload);
	});
});

describe("open rejects", () => {
	const payload = samples.task_request as ItemPayload;

	test("modification of any header field", async () => {
		const bytes = await sealFor(payload);
		const parts = split(bytes);
		const changes: Record<string, unknown> = {
			from: carol.id,
			to: carol.id,
			itemId: newId(),
			createdMs: (parts.header.createdMs as number) + 1,
			kind: "result",
			deliveryClass: "durable",
			taskId: newId(),
			deadlines: { claimMs: 30_001, overallMs: 3_600_000 },
			v: 2,
		};
		const expected: Record<string, EnvelopeErrorReason> = {
			from: "wrong_sender",
			to: "wrong_recipient",
			v: "malformed",
			// deadlines are only allowed on task_event items (structural rule).
			kind: "malformed",
		};
		expect(Object.keys(changes).sort()).toEqual(
			Object.keys(parts.header).sort(),
		);
		for (const [field, value] of Object.entries(changes)) {
			const headerBytes = encodeCanonical({ ...parts.header, [field]: value });
			const reason = await reasonOf(openAs(join({ ...parts, headerBytes })));
			expect([field, reason]).toEqual([
				field,
				expected[field] ?? "bad_signature",
			]);
		}
		// Removing optional fields is a modification too.
		for (const field of ["taskId", "deadlines"]) {
			const h = { ...parts.header };
			delete h[field];
			const reason = await reasonOf(
				openAs(join({ ...parts, headerBytes: encodeCanonical(h) })),
			);
			expect(["bad_signature", "malformed"]).toContain(reason);
		}
	});

	test("a relabelled kind without structural errors", async () => {
		const parts = split(await sealFor(samples.task_progress as ItemPayload));
		const headerBytes = encodeCanonical({ ...parts.header, kind: "result" });
		expect(await reasonOf(openAs(join({ ...parts, headerBytes })))).toBe(
			"bad_signature",
		);
	});

	test("modified enc, ciphertext or signature", async () => {
		const parts = split(await sealFor(payload));
		for (const changed of [
			{ ...parts, enc: flip(parts.enc) },
			{ ...parts, enc: flip(parts.enc, 0) },
			{ ...parts, ciphertext: flip(parts.ciphertext) },
			{ ...parts, ciphertext: flip(parts.ciphertext, 0) },
			{ ...parts, signature: flip(parts.signature) },
			{ ...parts, signature: flip(parts.signature, 0) },
		]) {
			expect(await reasonOf(openAs(join(changed)))).toBe("bad_signature");
		}
	});

	test("an envelope for another device", async () => {
		const bytes = await sealFor(payload, alice, bob);
		expect(await reasonOf(openAs(bytes, carol, alice))).toBe("wrong_recipient");
	});

	test("a redirected (re-addressed) envelope", async () => {
		const parts = split(await sealFor(payload, alice, bob));
		const headerBytes = encodeCanonical({ ...parts.header, to: carol.id });
		const redirected = join({ ...parts, headerBytes });
		expect(await reasonOf(openAs(redirected, carol, alice))).toBe(
			"bad_signature",
		);
	});

	test("a relabelled header even with a valid signature (AAD binding)", async () => {
		// Simulates a compromised signing key: the header is changed and
		// re-signed, but the ciphertext was bound to the original header.
		const parts = split(await sealFor(payload));
		const headerBytes = encodeCanonical({ ...parts.header, itemId: newId() });
		const signature = sign(
			alice.keys,
			envelopeSignatureInput(headerBytes, parts.enc, parts.ciphertext),
		);
		const relabelled = join({ ...parts, headerBytes, signature });
		expect(await reasonOf(openAs(relabelled))).toBe("decrypt_failed");
	});

	test("an envelope from a different sender than expected", async () => {
		const bytes = await sealFor(payload, carol, bob);
		expect(await reasonOf(openAs(bytes, bob, alice))).toBe("wrong_sender");
	});

	test("a header sender claimed by someone else", async () => {
		// Carol signs and seals but claims to be alice in the header.
		const header = { ...baseHeader(payload), from: alice.id };
		const bytes = await craft(header, encodeCanonical(payload), {
			from: carol,
		});
		expect(await reasonOf(openAs(bytes, bob, alice))).toBe("bad_signature");
	});

	test("a signature by the right key but encryption by another sender", async () => {
		const bytes = await craft(baseHeader(payload), encodeCanonical(payload), {
			from: carol,
			signer: alice,
		});
		expect(await reasonOf(openAs(bytes))).toBe("decrypt_failed");
	});

	test("header kind that does not match the payload", async () => {
		const p = samples.task_progress as ItemPayload;
		const bytes = await craft(
			{ ...baseHeader(p), kind: "result" },
			encodeCanonical(p),
		);
		expect(await reasonOf(openAs(bytes))).toBe("header_mismatch");
		const m = samples.message as ItemPayload;
		const asTask = await craft(
			{ ...baseHeader(m), kind: "task_event", taskId },
			encodeCanonical(m),
		);
		expect(await reasonOf(openAs(asTask))).toBe("header_mismatch");
		// A signal or receipt relabelled as a message, and the reverse.
		for (const k of ["receipt", "signal"]) {
			const x = samples[k] as ItemPayload;
			const asMessage = await craft(
				{ ...baseHeader(x), kind: "message" },
				encodeCanonical(x),
			);
			expect(await reasonOf(openAs(asMessage))).toBe("header_mismatch");
		}
		const asSignal = await craft(
			{ ...baseHeader(m), kind: "signal" },
			encodeCanonical(m),
		);
		expect(await reasonOf(openAs(asSignal))).toBe("header_mismatch");
		const { taskId: _, ...progressHeader } = baseHeader(p);
		const progressAsSignal = await craft(
			{ ...progressHeader, kind: "signal" },
			encodeCanonical(p),
		);
		expect(await reasonOf(openAs(progressAsSignal))).toBe("header_mismatch");
	});

	test("a signal's taskId never goes into the header", async () => {
		const x = samples.signal as ItemPayload;
		const bytes = await sealFor(x);
		expect(parseEnvelopeHeader(bytes).taskId).toBeUndefined();
		const withTask = await craft(
			{ ...baseHeader(x), kind: "task_event", taskId },
			encodeCanonical(x),
		);
		expect(await reasonOf(openAs(withTask))).toBe("header_mismatch");
	});

	test("header taskId, deliveryClass or deadlines that do not match", async () => {
		const plaintext = encodeCanonical(payload);
		const h = baseHeader(payload);
		const variants: Record<string, unknown>[] = [
			{ ...h, taskId: newId() },
			{ ...h, deliveryClass: "durable" },
			{ ...h, deadlines: { claimMs: 1 } },
			{ ...h, deadlines: {} },
		];
		const noDeadlines = { ...h };
		delete noDeadlines.deadlines;
		variants.push(noDeadlines);
		for (const header of variants) {
			expect(await reasonOf(openAs(await craft(header, plaintext)))).toBe(
				"header_mismatch",
			);
		}
	});

	test("structurally invalid headers (enforceable by the server)", async () => {
		const m = samples.message as ItemPayload;
		const p = samples.task_progress as ItemPayload;
		const bad = [
			{ ...baseHeader(m), taskId },
			{ ...baseHeader(m), kind: "signal", taskId },
			{ ...baseHeader(m), kind: "signal", deadlines: {} },
			{ ...baseHeader(p), taskId: undefined },
			{ ...baseHeader(p), deadlines: { claimMs: 1 }, kind: "result" },
			{ ...baseHeader(m), deadlines: { claimMs: 1 } },
			{ ...baseHeader(m), extra: 1 },
			{ ...baseHeader(m), deliveryClass: "sometimes" },
			{ ...baseHeader(m), createdMs: 2 ** 48 },
		];
		for (const header of bad) {
			const clean = JSON.parse(JSON.stringify(header));
			const bytes = await craft(clean, encodeCanonical(m));
			expect(() => parseEnvelopeHeader(bytes)).toThrow(EnvelopeError);
			expect(await reasonOf(openAs(bytes))).toBe("malformed");
		}
	});

	test("invalid or non-canonical payload plaintext", async () => {
		const m = samples.message as ItemPayload;
		const h = baseHeader(m);
		const cases: Uint8Array[] = [
			new Uint8Array([0x81]),
			new Uint8Array([0xf9, 0x3c, 0x00]),
			encodeCanonical({ ...m, extra: 1 }),
			encodeCanonical({ kind: "message" }),
			encodeCanonical(["message"]),
		];
		// Same payload map but with keys in insertion (unsorted) order.
		const sorted = encodeCanonical(m);
		const decoded = decodeCanonical(sorted) as Record<string, unknown>;
		expect(decoded.kind).toBe("message");
		const unsorted = new Uint8Array([
			0xa3,
			...encodeCanonical("text").subarray(0),
			...encodeCanonical(m.kind === "message" ? m.text : ""),
			...encodeCanonical("kind"),
			...encodeCanonical("message"),
			...encodeCanonical("threadId"),
			...encodeCanonical(threadId),
		]);
		cases.push(unsorted);
		for (const plaintext of cases) {
			expect(await reasonOf(openAs(await craft(h, plaintext)))).toBe(
				"invalid_payload",
			);
		}
	});

	test("unsupported payload kinds", async () => {
		const ft = {
			kind: "file_transfer",
			transferId: newId(),
			name: "a.bin",
			size: 1,
		};
		const h = { ...baseHeader(samples.message as ItemPayload) };
		expect(await reasonOf(openAs(await craft(h, encodeCanonical(ft))))).toBe(
			"invalid_payload",
		);
	});

	test("unsupported and mismatched versions", async () => {
		const parts = split(await sealFor(payload));
		expect(await reasonOf(openAs(join(parts, 2)))).toBe("unsupported_version");
		expect(await reasonOf(() => parseEnvelopeHeader(join(parts, 0)))).toBe(
			"unsupported_version",
		);
		expect(
			await reasonOf(() =>
				parseEnvelopeHeader(encodeCanonical(["1", parts.headerBytes])),
			),
		).toBe("malformed");
		// A future version with a different shape is still dispatched by v.
		expect(
			await reasonOf(() => parseEnvelopeHeader(encodeCanonical([7, { x: 1 }]))),
		).toBe("unsupported_version");
	});

	test("malformed envelopes", async () => {
		const parts = split(await sealFor(payload));
		const good = join(parts);
		const cases: Uint8Array[] = [
			new Uint8Array(0),
			good.subarray(0, good.length - 1),
			new Uint8Array([...good, 0x00]),
			encodeCanonical({ v: 1 }),
			encodeCanonical([]),
			encodeCanonical([1, parts.headerBytes, parts.enc, parts.ciphertext]),
			encodeCanonical([
				1,
				parts.header,
				parts.enc,
				parts.ciphertext,
				parts.signature,
			]),
			encodeCanonical([
				1,
				parts.headerBytes,
				parts.enc.subarray(1),
				parts.ciphertext,
				parts.signature,
			]),
			encodeCanonical([
				1,
				parts.headerBytes,
				parts.enc,
				parts.ciphertext.subarray(0, 15),
				parts.signature,
			]),
			encodeCanonical([
				1,
				parts.headerBytes,
				parts.enc,
				parts.ciphertext,
				parts.signature.subarray(1),
			]),
			encodeCanonical([
				1,
				new Uint8Array(0),
				parts.enc,
				parts.ciphertext,
				parts.signature,
			]),
			encodeCanonical([
				1,
				new Uint8Array(513),
				parts.enc,
				parts.ciphertext,
				parts.signature,
			]),
			// Header bytes that are not canonical (non-shortest version 0x18 0x01).
			encodeCanonical([
				1,
				new Uint8Array([
					parts.headerBytes[0] as number,
					...parts.headerBytes.subarray(1).map((b) => b),
					0x00,
				]),
				parts.enc,
				parts.ciphertext,
				parts.signature,
			]),
		];
		for (const bytes of cases) {
			expect(await reasonOf(() => parseEnvelopeHeader(bytes))).toBe(
				"malformed",
			);
			expect(await reasonOf(openAs(bytes))).toBe("malformed");
		}
	});

	test("oversize envelopes before decoding", async () => {
		// Not valid CBOR at all: the size check must come first.
		const huge = new Uint8Array(MAX_ENVELOPE_BYTES + 1).fill(0xff);
		expect(await reasonOf(() => parseEnvelopeHeader(huge))).toBe("too_large");
		expect(await reasonOf(openAs(huge))).toBe("too_large");
		// Within the envelope limit but with a ciphertext above the payload limit.
		const parts = split(await sealFor(payload));
		const bigCt = new Uint8Array(MAX_INLINE_PAYLOAD_BYTES + 17);
		const bytes = join({ ...parts, ciphertext: bigCt });
		expect(bytes.length).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
		expect(await reasonOf(() => parseEnvelopeHeader(bytes))).toBe("too_large");
	});

	test("caller errors", async () => {
		const bytes = await sealFor(payload);
		expect(
			await reasonOf(
				openAs(bytes, bob, alice, { recipientDeviceId: carol.id }),
			),
		).toBe("invalid_argument");
		expect(
			await reasonOf(
				openAs(bytes, bob, alice, {
					senderSigningPublicKey: new Uint8Array(5),
				}),
			),
		).toBe("invalid_argument");
		expect(
			await reasonOf(
				openAs(bytes, bob, alice, {
					senderEncryptionPublicKey: new Uint8Array(5),
				}),
			),
		).toBe("invalid_argument");
		expect(await reasonOf(openAs("x" as unknown as Uint8Array))).toBe(
			"invalid_argument",
		);
	});

	test("caller sender keys are checked before the envelope", async () => {
		// Misrouted (for carol) and a bad pinned key: the caller error wins.
		const misrouted = await sealFor(payload, alice, carol);
		for (const extra of [
			{ senderSigningPublicKey: new Uint8Array(31) },
			{ senderEncryptionPublicKey: new Uint8Array(33) },
			{ senderSigningPublicKey: "x" as unknown as Uint8Array },
		]) {
			expect(await reasonOf(openAs(misrouted, bob, alice, extra))).toBe(
				"invalid_argument",
			);
		}
		expect(
			await reasonOf(() =>
				verifyEnvelopeSignature(new Uint8Array(0), new Uint8Array(31)),
			),
		).toBe("invalid_argument");
	});

	test("invalid skew, age or now options fail closed", async () => {
		const bytes = await sealFor(payload, alice, bob, { now: 1_000_000 });
		const bad = [Number.NaN, -1, Number.POSITIVE_INFINITY, 1.5, 2 ** 53];
		for (const value of bad) {
			for (const key of ["maxSkewMs", "maxAgeMs", "now"] as const) {
				expect([
					key,
					value,
					await reasonOf(openAs(bytes, bob, alice, { [key]: value })),
				]).toEqual([key, value, "invalid_argument"]);
			}
		}
		await openAs(bytes, bob, alice, {
			now: 1_000_000,
			maxSkewMs: 0,
			maxAgeMs: 0,
		});
	});

	test("non-canonical outer heads", async () => {
		const good = await sealFor(payload);
		const parts = split(good);
		// Header byte string length 0x9d written as 0x59 0x00 0x9d instead of 0x58 0x9d.
		const headerLen = parts.headerBytes.length;
		expect(headerLen).toBeGreaterThan(23);
		expect(headerLen).toBeLessThan(256);
		const rest = good.subarray(3 + headerLen);
		const longForm = new Uint8Array([
			0x85,
			0x01,
			0x59,
			0x00,
			headerLen,
			...parts.headerBytes,
			...rest,
		]);
		expect(await reasonOf(() => parseEnvelopeHeader(longForm))).toBe(
			"malformed",
		);
		// Array count in long form (0x98 0x05).
		const longCount = new Uint8Array([0x98, 0x05, ...good.subarray(1)]);
		expect(await reasonOf(() => parseEnvelopeHeader(longCount))).toBe(
			"malformed",
		);
		// Indefinite-length array.
		const indefinite = new Uint8Array([0x9f, ...good.subarray(1), 0xff]);
		expect(await reasonOf(() => parseEnvelopeHeader(indefinite))).toBe(
			"malformed",
		);
	});

	test("hostile 1 MB inputs are rejected quickly without building them", async () => {
		const size = MAX_ENVELOPE_BYTES - 16;
		const hostile = (head: number[], fill: number) => {
			const bytes = new Uint8Array(size).fill(fill);
			bytes.set(head);
			return bytes;
		};
		const n = size - 5;
		const count = [
			0x9a,
			n >>> 24,
			(n >>> 16) & 0xff,
			(n >>> 8) & 0xff,
			n & 0xff,
		];
		const cases: [string, Uint8Array, EnvelopeErrorReason?][] = [
			["array of empty arrays", hostile(count, 0x80)],
			["array of empty maps", hostile(count, 0xa0)],
			// Version 0 is not decodable: rejected right after reading item 0.
			["array of zeros", hostile(count, 0x00), "unsupported_version"],
			["v1 then empty arrays", hostile([0x9a, 0, 0x10, 0, 0, 0x01], 0x80)],
			["deep nesting", hostile([], 0x81)],
			[
				"huge byte string claim",
				hostile(
					[0x85, 0x01, 0x5b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
					0,
				),
			],
			[
				"huge array claim",
				hostile([0x9b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 0),
			],
		];
		for (const [name, bytes, expected = "malformed"] of cases) {
			const start = performance.now();
			const reason = await reasonOf(() => parseEnvelopeHeader(bytes));
			const elapsed = performance.now() - start;
			expect([name, reason]).toEqual([name, expected]);
			expect([name, elapsed < 20]).toEqual([name, true]);
		}
	});
});

describe("timestamps and replay", () => {
	const payload = samples.message as ItemPayload;

	test("skew checks are opt-in", async () => {
		const bytes = await sealFor(payload, alice, bob, { now: 1_000_000 });
		// Days-old stored items open by default.
		await openAs(bytes, bob, alice, { now: 1_000_000 + 10 * 86_400_000 });
		expect(
			await reasonOf(
				openAs(bytes, bob, alice, {
					now: 1_000_000 - 60_001,
					maxSkewMs: 60_000,
				}),
			),
		).toBe("clock_skew");
		await openAs(bytes, bob, alice, {
			now: 1_000_000 - 60_000,
			maxSkewMs: 60_000,
		});
		expect(
			await reasonOf(
				openAs(bytes, bob, alice, { now: 1_000_000 + 5001, maxAgeMs: 5000 }),
			),
		).toBe("clock_skew");
		await openAs(bytes, bob, alice, { now: 1_000_000 + 5000, maxAgeMs: 5000 });
	});

	test("a replayed envelope is rejected by the guard once remembered", async () => {
		const guard = new MemoryReplayGuard();
		const bytes = await sealFor(payload);
		const opened = await openAs(bytes, bob, alice, { replayGuard: guard });
		// Not committed yet: a redelivery still opens (open never records).
		await openAs(bytes, bob, alice, { replayGuard: guard });
		expect(guard.size).toBe(0);
		guard.remember(opened.header.from, opened.header.itemId);
		const err = await reasonOf(
			openAs(bytes, bob, alice, { replayGuard: guard }),
		);
		expect(err).toBe("replay");
		// A fresh envelope with a new item ID passes.
		await openAs(await sealFor(payload), bob, alice, { replayGuard: guard });
	});

	test("invalid envelopes are rejected before the guard", async () => {
		const guard = new MemoryReplayGuard();
		const parts = split(await sealFor(payload));
		const header = decodeEnvelope(join(parts)).header;
		guard.remember(header.from, header.itemId);
		const forged = join({ ...parts, signature: flip(parts.signature) });
		expect(
			await reasonOf(openAs(forged, bob, alice, { replayGuard: guard })),
		).toBe("bad_signature");
	});

	test("the guard is keyed by sender and item ID", async () => {
		const guard = new MemoryReplayGuard();
		const itemId = newId();
		const fromAlice = await openAs(
			await sealFor(payload, alice, bob, { itemId }),
			bob,
			alice,
			{ replayGuard: guard },
		);
		guard.remember(fromAlice.header.from, fromAlice.header.itemId);
		await openAs(await sealFor(payload, carol, bob, { itemId }), bob, carol, {
			replayGuard: guard,
		});
		expect(guard.seen(carol.id, itemId)).toBe(false);
		expect(guard.seen(alice.id, itemId)).toBe(true);
	});

	test("MemoryReplayGuard checks without recording and forgets the oldest entries", () => {
		const guard = new MemoryReplayGuard(2);
		expect(guard.seen("a", "1")).toBe(false);
		expect(guard.seen("a", "1")).toBe(false);
		guard.remember("a", "1");
		expect(guard.seen("a", "1")).toBe(true);
		guard.remember("a", "1");
		guard.remember("a", "2");
		guard.remember("a", "3");
		expect(guard.size).toBe(2);
		expect(guard.seen("a", "1")).toBe(false);
		expect(guard.seen("a", "2")).toBe(true);
		expect(guard.seen("a", "3")).toBe(true);
		expect(() => new MemoryReplayGuard(0)).toThrow(RangeError);
	});
});

describe("keyless operations", () => {
	test("parseEnvelopeHeader needs no keys", async () => {
		const bytes = await sealFor(samples.task_result as ItemPayload);
		const header = parseEnvelopeHeader(bytes);
		expect(header.from).toBe(alice.id);
		expect(header.to).toBe(bob.id);
		expect(header.kind).toBe("result");
		expect(header.taskId).toBe(taskId);
	});

	test("verifyEnvelopeSignature checks authenticity without decrypting", async () => {
		const bytes = await sealFor(samples.message as ItemPayload);
		expect(verifyEnvelopeSignature(bytes, alice.signing).from).toBe(alice.id);
		expect(
			await reasonOf(() => verifyEnvelopeSignature(bytes, carol.signing)),
		).toBe("wrong_sender");
		const parts = split(bytes);
		expect(
			await reasonOf(() =>
				verifyEnvelopeSignature(
					join({ ...parts, ciphertext: flip(parts.ciphertext) }),
					alice.signing,
				),
			),
		).toBe("bad_signature");
	});

	test("errors carry protocol error codes", async () => {
		try {
			parseEnvelopeHeader(new Uint8Array(MAX_ENVELOPE_BYTES + 1));
		} catch (error) {
			expect((error as EnvelopeError).code).toBe("payload_too_large");
		}
		const bytes = await sealFor(samples.message as ItemPayload);
		try {
			await openAs(bytes, carol, alice);
		} catch (error) {
			expect((error as EnvelopeError).code).toBe("forbidden");
		}
		expect.assertions(2);
	});
});

test("MILESTONE: two in-memory devices exchange envelopes both ways", async () => {
	const a = newDevice();
	const b = newDevice();
	const guardA = new MemoryReplayGuard();
	const guardB = new MemoryReplayGuard();
	const conversation = newId();
	const task = newId();

	const send = (from: Device, to: Device, payload: ItemPayload) =>
		sealFor(payload, from, to);
	const receive = (
		bytes: Uint8Array,
		at: Device,
		from: Device,
		guard: MemoryReplayGuard,
	) => openAs(bytes, at, from, { replayGuard: guard, maxSkewMs: 60_000 });

	const script: [Device, Device, ItemPayload][] = [
		[
			a,
			b,
			{
				kind: "message",
				threadId: conversation,
				text: "hi, can you run the tests?",
			},
		],
		[b, a, { kind: "message", threadId: conversation, text: "send me a task" }],
		[
			a,
			b,
			{
				kind: "task_request",
				taskId: task,
				threadId: conversation,
				title: "Run tests",
				instructions: "bun test",
				deliveryClass: "durable",
				deadlines: { overallMs: 600_000 },
			},
		],
		[b, a, { kind: "task_progress", taskId: task, note: "started" }],
		[
			b,
			a,
			{ kind: "task_input_request", taskId: task, question: "all packages?" },
		],
		[a, b, { kind: "task_input_answer", taskId: task, answer: "yes" }],
		[
			b,
			a,
			{ kind: "task_result", taskId: task, status: "completed", output: "ok" },
		],
		[a, b, { kind: "message", threadId: conversation, text: "thanks!" }],
	];

	const delivered: string[] = [];
	for (const [from, to, payload] of script) {
		const bytes = await send(from, to, payload);
		// The relay only sees the header.
		const header = parseEnvelopeHeader(bytes);
		expect(header.to).toBe(to.id);
		if ("text" in payload) {
			expect(new TextDecoder().decode(bytes)).not.toContain(payload.text);
		}
		const guard = to === a ? guardA : guardB;
		const opened = await receive(bytes, to, from, guard);
		// The receiver commits the item to its store, then remembers it.
		guard.remember(opened.header.from, opened.header.itemId);
		expect(opened.payload).toEqual(payload);
		expect(opened.header.from).toBe(from.id);
		delivered.push(`${opened.header.kind}:${opened.payload.kind}`);
		// Replays are dropped, and nobody else can open it.
		expect(await reasonOf(receive(bytes, to, from, guard))).toBe("replay");
		const other = to === a ? b : a;
		expect(await reasonOf(openAs(bytes, other, from))).toBe("wrong_recipient");
	}
	expect(delivered).toEqual([
		"message:message",
		"message:message",
		"task_event:task_request",
		"task_event:task_progress",
		"task_event:task_input_request",
		"task_event:task_input_answer",
		"result:task_result",
		"message:message",
	]);
});
