import { describe, expect, test } from "bun:test";
import {
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
	verify,
} from "@collab-mcp/crypto";
import { decodeCanonical, encodeCanonical } from "./cbor.ts";
import { ENVELOPE_SIGNATURE_DOMAIN, MAX_ENVELOPE_BYTES } from "./envelope.ts";
import { newId } from "./ids.ts";
import {
	base64UrlDecode,
	base64UrlEncode,
	buildDeviceRegistration,
	ClientFrame,
	CONNECT_CHALLENGE_DOMAIN,
	ContactsChangedFrame,
	connectChallengeInput,
	DELIVERY_WINDOW_BYTES,
	DELIVERY_WINDOW_ITEMS,
	DEVICE_REGISTRATION_DOMAIN,
	DEVICE_REQUEST_DOMAIN,
	DeviceRegistrationRequest,
	decodeFrame,
	deviceRegistrationInput,
	deviceRequestInput,
	encodeFrame,
	FrameError,
	MAX_FRAME_BYTES,
	MAX_TOKEN_LENGTH,
	PRE_AUTH_MAX_FRAME_BYTES,
	ServerFrame,
	signConnectChallenge,
	signDeviceRequest,
	verifyConnectChallenge,
} from "./transport.ts";

describe("base64url", () => {
	test("round trip and strictness", () => {
		for (const n of [0, 1, 2, 3, 31, 32, 64]) {
			const bytes = new Uint8Array(n).map((_, i) => (i * 37) & 0xff);
			const text = base64UrlEncode(bytes);
			expect(text).not.toMatch(/[+/=]/);
			expect(base64UrlDecode(text)).toEqual(bytes);
		}
		expect(base64UrlDecode("AA==")).toBeUndefined();
		expect(base64UrlDecode("A+")).toBeUndefined();
		expect(base64UrlDecode("A")).toBeUndefined();
		// Non-canonical trailing bits.
		expect(base64UrlDecode("AB")).toBeUndefined();
		expect(base64UrlDecode("AA")).toEqual(new Uint8Array([0]));
	});
});

describe("frames", () => {
	test("encode/decode client and server frames", () => {
		const hello = {
			t: "hello",
			versions: [1],
			token: "tok",
			deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
			instanceId: newId(),
			interactive: true,
		};
		const decoded = decodeFrame(encodeFrame(hello));
		expect(ClientFrame.parse(decoded)).toEqual(hello as never);
		const error = { t: "error", code: "forbidden", ref: undefined };
		expect(decodeFrame(encodeFrame(error))).toEqual({
			t: "error",
			code: "forbidden",
		});
		expect(ServerFrame.safeParse({ t: "error", code: "nope" }).success).toBe(
			false,
		);
		expect(
			ServerFrame.safeParse({
				t: "challenge",
				nonce: new Uint8Array(31),
				serverId: "x",
			}).success,
		).toBe(false);
		expect(
			ClientFrame.safeParse({
				t: "send",
				envelope: new Uint8Array(1),
				ref: "a b",
			}).success,
		).toBe(false);
		expect(ClientFrame.safeParse({ ...hello, extra: 1 }).success).toBe(false);
	});

	test("contacts_changed is a bare notice outside the core server frames", () => {
		const frame = decodeFrame(encodeFrame({ t: "contacts_changed" }));
		expect(ContactsChangedFrame.parse(frame)).toEqual({
			t: "contacts_changed",
		});
		expect(
			ContactsChangedFrame.safeParse({ t: "contacts_changed", deviceId: "x" })
				.success,
		).toBe(false);
		expect(ServerFrame.safeParse(frame).success).toBe(false);
	});

	test("decodeFrame rejects non-maps, bad types, non-canonical and oversize input", () => {
		const bad = [
			encodeCanonical([1, 2]),
			encodeCanonical({ x: 1 }),
			encodeCanonical({ t: 1 }),
			encodeCanonical({ t: "Hello" }),
			new Uint8Array([0xa1, 0x61, 0x74, 0x78, 0x01, 0x61]),
			new Uint8Array([0xff]),
			new Uint8Array(MAX_FRAME_BYTES + 1),
		];
		for (const b of bad) expect(() => decodeFrame(b)).toThrow(FrameError);
		expect(MAX_FRAME_BYTES).toBeGreaterThan(MAX_ENVELOPE_BYTES);
	});
});

describe("signed structures", () => {
	const keys = generateDeviceKeys();
	const pub = devicePublicKeys(keys);
	const deviceId = deviceIdFromSigningKey(pub.signing);

	test("connect challenge: domain separated, bound to server, nonce, device, instance", () => {
		const nonce = new Uint8Array(32).fill(5);
		const instanceId = newId();
		const challenge = { serverId: "https://relay.example", nonce };
		const sig = signConnectChallenge(keys, challenge, deviceId, instanceId);
		expect(
			verifyConnectChallenge(pub.signing, challenge, deviceId, instanceId, sig),
		).toBe(true);
		expect(
			verifyConnectChallenge(
				pub.signing,
				{ ...challenge, serverId: "https://other.example" },
				deviceId,
				instanceId,
				sig,
			),
		).toBe(false);
		expect(
			verifyConnectChallenge(
				pub.signing,
				{ ...challenge, nonce: new Uint8Array(32) },
				deviceId,
				instanceId,
				sig,
			),
		).toBe(false);
		expect(
			verifyConnectChallenge(pub.signing, challenge, deviceId, newId(), sig),
		).toBe(false);
		const input = decodeCanonical(
			connectChallengeInput(challenge.serverId, nonce, deviceId, instanceId),
		) as unknown[];
		expect(input[0]).toBe(CONNECT_CHALLENGE_DOMAIN);
		expect(ENVELOPE_SIGNATURE_DOMAIN).not.toBe(CONNECT_CHALLENGE_DOMAIN);
	});

	test("device registration proof covers server, fields and timestamp", () => {
		const fields = {
			serverId: "https://relay.example",
			accountId: "acct-1",
			deviceId,
			encryptionPublicKey: pub.encryption,
			displayName: "laptop",
			supportedVersions: [1],
			timestamp: 1_700_000_000_000,
		};
		const body = buildDeviceRegistration(keys, {
			serverId: fields.serverId,
			accountId: fields.accountId,
			displayName: fields.displayName,
			supportedVersions: fields.supportedVersions,
			timestamp: fields.timestamp,
		});
		expect(DeviceRegistrationRequest.parse(body)).toEqual(body);
		const proof = base64UrlDecode(body.proof) as Uint8Array;
		expect(verify(pub.signing, deviceRegistrationInput(fields), proof)).toBe(
			true,
		);
		const changes = [
			{ serverId: "https://other.example" },
			{ accountId: "acct-2" },
			{ encryptionPublicKey: new Uint8Array(32) },
			{ displayName: "evil" },
			{ supportedVersions: [99] },
			{ timestamp: fields.timestamp + 1 },
		];
		for (const change of changes) {
			expect(
				verify(
					pub.signing,
					deviceRegistrationInput({ ...fields, ...change }),
					proof,
				),
			).toBe(false);
		}
		const input = decodeCanonical(deviceRegistrationInput(fields)) as unknown[];
		expect(input[0]).toBe(DEVICE_REGISTRATION_DOMAIN);
		expect(input).toHaveLength(8);
		expect(
			DeviceRegistrationRequest.safeParse({ ...body, proof: "AAAA" }).success,
		).toBe(false);
		const { timestamp: _, ...noTimestamp } = body;
		expect(DeviceRegistrationRequest.safeParse(noTimestamp).success).toBe(
			false,
		);
	});

	test("device request headers are bound to the server", () => {
		const request = {
			serverId: "https://relay.example",
			deviceId,
			method: "get",
			path: "/v1/contacts",
			timestampMs: 123,
		};
		const headers = signDeviceRequest(keys, request);
		expect(headers["x-collab-timestamp"]).toBe("123");
		const sig = base64UrlDecode(headers["x-collab-signature"] ?? "");
		expect(sig).toBeDefined();
		expect(
			verify(
				pub.signing,
				deviceRequestInput({ ...request, method: "GET" }),
				sig as Uint8Array,
			),
		).toBe(true);
		for (const change of [
			{ method: "DELETE" },
			{ serverId: "https://other.example" },
			{ path: "/v1/devices/self" },
			{ timestampMs: 124 },
		]) {
			expect(
				verify(
					pub.signing,
					deviceRequestInput({ ...request, ...change }),
					sig as Uint8Array,
				),
			).toBe(false);
		}
		const input = decodeCanonical(deviceRequestInput(request)) as unknown[];
		expect(input.slice(0, 3)).toEqual([
			DEVICE_REQUEST_DOMAIN,
			"https://relay.example",
			"GET",
		]);
	});

	test("a maximal hello fits the pre-auth frame cap", () => {
		const hello = encodeFrame({
			t: "hello",
			versions: Array.from({ length: 32 }, (_, i) => 65535 - i),
			token: "x".repeat(MAX_TOKEN_LENGTH),
			deviceId,
			instanceId: newId(),
			interactive: true,
		});
		expect(hello.length).toBeLessThanOrEqual(PRE_AUTH_MAX_FRAME_BYTES);
		expect(DELIVERY_WINDOW_BYTES).toBeGreaterThan(MAX_FRAME_BYTES);
		expect(DELIVERY_WINDOW_ITEMS).toBeGreaterThan(0);
	});
});
