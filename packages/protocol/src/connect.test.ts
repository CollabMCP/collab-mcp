import { describe, expect, test } from "bun:test";
import {
	connectSecretToPassword,
	cpaceInitiator,
	cpaceResponder,
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
} from "@collabmcp/crypto";
import { decodeCanonical, encodeCanonical } from "./cbor.ts";
import {
	CONNECT_AD_DOMAIN,
	CONNECT_ROUTING_DIGITS,
	type ConnectAd,
	ConnectClientFrame,
	CwDoneFrame,
	CwFailedFrame,
	CwJoinedFrame,
	CwJoinFrame,
	CwJoinOkFrame,
	CwOpenFrame,
	CwRespondFrame,
	checkPeerConnectAd,
	connectCi,
	connectNameFromDisplayName,
	connectSid,
	encodeConnectAd,
	fallbackConnectName,
	foldConnectText,
	formatConnectCode,
	generateConnectCode,
	groupConnectCi,
	groupConnectDataAad,
	MAX_CONNECT_PAKE_MESSAGE_BYTES,
	normalizeRoutingCode,
	parseConnectAd,
	parseConnectCode,
	randomDigits,
	sanitizeConnectMessage,
} from "./connect.ts";
import { newId } from "./ids.ts";

function hex(b: Uint8Array): string {
	return Buffer.from(b).toString("hex");
}
function unhex(s: string): Uint8Array {
	return new Uint8Array(Buffer.from(s, "hex"));
}

function newAd(displayName = "laptop"): ConnectAd {
	const pub = devicePublicKeys(generateDeviceKeys());
	return {
		deviceId: deviceIdFromSigningKey(pub.signing),
		signingPublicKey: pub.signing,
		encryptionPublicKey: pub.encryption,
		displayName,
	};
}

interface Vectors {
	nameDeviceId: string;
	names: Array<{ displayName: string; name: string }>;
	codes: Array<{
		input: string;
		parsed: { name: string; routingCode: string; secret: string } | null;
	}>;
	encodings: {
		windowId: string;
		sid: string;
		routingCode: string;
		initiatorDeviceId: string;
		responderDeviceId: string;
		ci: string;
		ad: {
			deviceId: string;
			signingPublicKey: string;
			encryptionPublicKey: string;
			displayName: string;
		};
		adBytes: string;
	};
}

const vectors = (await Bun.file(
	new URL("../../../spec/test-vectors/connect.json", import.meta.url),
).json()) as Vectors;

describe("connect codes", () => {
	test("name derivation vectors", () => {
		for (const v of vectors.names) {
			expect(
				connectNameFromDisplayName(v.displayName, vectors.nameDeviceId),
			).toBe(v.name);
		}
	});

	test("folding keeps accented and stroked letters", () => {
		expect(foldConnectText("J\u00fcrgen \u0141ukasz S\u00f8ren")).toBe(
			"jurgen lukasz soren",
		);
		expect(foldConnectText("Stra\u00dfe \u00de\u00f3r \u0110or\u0111e")).toBe(
			"strasse thor dorde",
		);
		expect(foldConnectText("\u00c6 \u0152 \u0131")).toBe("ae oe i");
		// Not dropped: other characters stay (the name filter removes them).
		expect(foldConnectText("bob!")).toBe("bob!");
	});

	test("fallback name is derived from the device id, not shared", () => {
		const a = newAd().deviceId;
		const b = newAd().deviceId;
		const nameA = connectNameFromDisplayName("\u5f20\u4f1f", a);
		expect(nameA).toBe(fallbackConnectName(a));
		expect(nameA).toMatch(/^d[a-z2-7]{4}$/);
		expect(connectNameFromDisplayName("...", a)).toBe(nameA);
		// 20 bits: two random devices practically never share it.
		expect(fallbackConnectName(b)).not.toBe(nameA);
		expect(() => fallbackConnectName("x")).toThrow(RangeError);
		expect(connectNameFromDisplayName("bob", a)).toBe("bob");
	});

	test("typed codes are folded like names", () => {
		const name = connectNameFromDisplayName("J\u00fcrgen", newAd().deviceId);
		expect(parseConnectCode(`J\u00fcrgen#07-1234`)?.routingCode).toBe(
			`${name}#07`,
		);
		expect(normalizeRoutingCode("S\u00f8ren # 07")).toBe("soren#07");
		// Characters outside the alphabet after folding are still rejected.
		expect(parseConnectCode("bob!#07-1234")).toBeUndefined();
	});

	test("code parsing vectors", () => {
		for (const v of vectors.codes) {
			expect(parseConnectCode(v.input) ?? null).toEqual(v.parsed);
		}
	});

	test("routing code normalization", () => {
		expect(normalizeRoutingCode(" Bob # 25 ")).toBe("bob#25");
		expect(normalizeRoutingCode("ＢＯＢ#２５")).toBe("bob#25");
		expect(normalizeRoutingCode("bob#5")).toBeUndefined();
		expect(normalizeRoutingCode("bob#255")).toBeUndefined();
		expect(normalizeRoutingCode("b\u00f6b#25")).toBe("bob#25");
		expect(normalizeRoutingCode("b\u00e4\u00e4!#25")).toBeUndefined();
		expect(normalizeRoutingCode(`${"a".repeat(33)}#25`)).toBeUndefined();
		expect(normalizeRoutingCode("#25")).toBeUndefined();
	});

	test("generate and format", () => {
		const code = generateConnectCode("bob");
		expect(CONNECT_ROUTING_DIGITS).toBe(2);
		expect(code.routingCode).toMatch(/^bob#[0-9]{2}$/);
		expect(code.secret).toMatch(/^[0-9]{4}$/);
		const text = formatConnectCode(code);
		expect(parseConnectCode(text)).toEqual(code);
		expect(() => generateConnectCode("Bob")).toThrow(RangeError);
		expect(() =>
			formatConnectCode({ routingCode: "bob#2", secret: "1234" }),
		).toThrow(RangeError);
	});

	test("randomDigits rejects biased bytes", () => {
		const bytes = [255, 250, 7, 249, 3, 0];
		let i = 0;
		const random = (n: number) =>
			new Uint8Array(Array.from({ length: n }, () => bytes[i++ % 6] as number));
		expect(randomDigits(4, random)).toBe("7930");
	});
});

describe("PAKE inputs", () => {
	test("encoding vectors", () => {
		const e = vectors.encodings;
		expect(hex(connectSid(e.windowId))).toBe(e.sid);
		expect(
			hex(connectCi(e.routingCode, e.initiatorDeviceId, e.responderDeviceId)),
		).toBe(e.ci);
		const ad: ConnectAd = {
			deviceId: e.ad.deviceId,
			signingPublicKey: unhex(e.ad.signingPublicKey),
			encryptionPublicKey: unhex(e.ad.encryptionPublicKey),
			displayName: e.ad.displayName,
		};
		expect(hex(encodeConnectAd(ad))).toBe(e.adBytes);
		expect(parseConnectAd(unhex(e.adBytes))).toEqual(ad);
	});

	test("input validation", () => {
		expect(() => connectSid("not-a-uuid")).toThrow(RangeError);
		const a = newAd();
		const b = newAd();
		expect(() => connectCi("Bob#25", a.deviceId, b.deviceId)).toThrow(
			RangeError,
		);
		expect(() => connectCi("bob#25", "x", b.deviceId)).toThrow(RangeError);
		expect(() => encodeConnectAd({ ...a, deviceId: b.deviceId })).toThrow(
			RangeError,
		);
		expect(() => encodeConnectAd({ ...a, displayName: "" })).toThrow(
			RangeError,
		);
		expect(() =>
			encodeConnectAd({ ...a, signingPublicKey: new Uint8Array(31) }),
		).toThrow(RangeError);
	});

	test("AD parsing is strict", () => {
		const a = newAd();
		const good = encodeConnectAd(a);
		expect(parseConnectAd(good)).toEqual(a);
		const fields = [
			CONNECT_AD_DOMAIN,
			a.deviceId,
			a.signingPublicKey,
			a.encryptionPublicKey,
			a.displayName,
		];
		const bad: unknown[] = [
			[...fields, "extra"],
			fields.slice(0, 4),
			["collab-mcp/v1/other", ...fields.slice(1)],
			[CONNECT_AD_DOMAIN, newAd().deviceId, ...fields.slice(2)],
			[...fields.slice(0, 3), new Uint8Array(33), a.displayName],
			[...fields.slice(0, 4), "line\nbreak"],
			{ ad: fields },
		];
		for (const value of bad) {
			expect(parseConnectAd(encodeCanonical(value))).toBeUndefined();
		}
		expect(parseConnectAd(new Uint8Array([...good, 0]))).toBeUndefined();
		// Non-canonical: a definite array header encoded with a longer length.
		const nonCanonical = new Uint8Array([0x98, 0x05, ...good.subarray(1)]);
		expect(parseConnectAd(nonCanonical)).toBeUndefined();
		expect(parseConnectAd(new Uint8Array())).toBeUndefined();
		expect(decodeCanonical(good)).toBeArray();
	});

	test("peer AD check", () => {
		const own = newAd();
		const peer = newAd();
		const ownAd = encodeConnectAd(own);
		const peerAd = encodeConnectAd(peer);
		expect(checkPeerConnectAd(peerAd, ownAd, peer.deviceId)).toEqual({
			ok: true,
			peer,
		});
		expect(checkPeerConnectAd(ownAd, ownAd, own.deviceId)).toEqual({
			ok: false,
			reason: "own_ad",
		});
		// Same device with another display name is still the own device.
		const ownRenamed = encodeConnectAd({ ...own, displayName: "other" });
		expect(checkPeerConnectAd(ownRenamed, ownAd, own.deviceId)).toMatchObject({
			ok: false,
			reason: "own_ad",
		});
		expect(checkPeerConnectAd(peerAd, ownAd, own.deviceId)).toMatchObject({
			ok: false,
			reason: "wrong_device",
		});
		// A broken own AD is a local bug, not a peer failure.
		expect(() =>
			checkPeerConnectAd(peerAd, new Uint8Array([1]), peer.deviceId),
		).toThrow(RangeError);
		expect(
			checkPeerConnectAd(new Uint8Array([1, 2]), ownAd, peer.deviceId),
		).toMatchObject({ ok: false, reason: "malformed" });
	});

	test("a full CPace run with these inputs fits the frame limits", () => {
		const typer = newAd("desktop");
		const owner = newAd("laptop");
		const windowId = newId();
		const sid = connectSid(windowId);
		const ci = connectCi("bob#25", typer.deviceId, owner.deviceId);
		const password = connectSecretToPassword("8741");
		const a = cpaceInitiator({ password, sid, ci, ad: encodeConnectAd(typer) });
		expect(a.message.length).toBeLessThanOrEqual(
			MAX_CONNECT_PAKE_MESSAGE_BYTES,
		);
		const b = cpaceResponder(
			{ password, sid, ci, ad: encodeConnectAd(owner) },
			a.message,
		);
		expect(
			CwRespondFrame.safeParse({
				t: "cw_respond",
				windowId,
				msgB: b.message,
				tagB: b.confirmationTag,
			}).success,
		).toBe(true);
		const ra = a.receive(b.message, b.confirmationTag);
		if (!ra.ok) throw ra.error;
		const rb = b.verify(ra.confirmationTag);
		if (!rb.ok) throw new Error("responder failed");
		expect(
			checkPeerConnectAd(ra.peerAd, encodeConnectAd(typer), owner.deviceId),
		).toMatchObject({ ok: true });
		expect(
			checkPeerConnectAd(rb.peerAd, encodeConnectAd(owner), typer.deviceId),
		).toMatchObject({ ok: true });
	});
});

describe("frames", () => {
	test("routing codes in frames must be canonical", () => {
		expect(
			CwOpenFrame.safeParse({ t: "cw_open", routingCode: "bob#25" }).success,
		).toBe(true);
		expect(
			CwOpenFrame.safeParse({ t: "cw_open", routingCode: "Bob#25" }).success,
		).toBe(false);
		expect(
			CwJoinFrame.safeParse({
				t: "cw_join",
				routingCode: "bob#25",
				extra: 1,
			}).success,
		).toBe(false);
	});

	test("failure reasons and message bound", () => {
		const windowId = newId();
		expect(
			CwFailedFrame.safeParse({
				t: "cw_failed",
				windowId,
				reason: "possible_interception",
			}).success,
		).toBe(true);
		expect(
			CwFailedFrame.safeParse({ t: "cw_failed", windowId, reason: "other" })
				.success,
		).toBe(false);
		expect(
			CwFailedFrame.safeParse({
				t: "cw_failed",
				windowId,
				reason: "denied",
				message: "x".repeat(201),
			}).success,
		).toBe(false);
	});

	test("identity fields: handles and server host", () => {
		const windowId = newId();
		const deviceId = newAd().deviceId;
		const ok = {
			t: "cw_join_ok",
			windowId,
			routingCode: "bob#25",
			ownerDeviceId: deviceId,
			serverHost: "collab.example",
		};
		expect(CwJoinOkFrame.safeParse(ok).success).toBe(true);
		expect(
			CwJoinOkFrame.safeParse({ ...ok, ownerHandle: "alice" }).success,
		).toBe(true);
		for (const ownerHandle of [
			"",
			"a@b",
			"a b",
			"Alice",
			"\u00e4",
			"x".repeat(33),
		]) {
			expect(CwJoinOkFrame.safeParse({ ...ok, ownerHandle }).success).toBe(
				false,
			);
		}
		for (const serverHost of [
			"127.0.0.1:8787",
			"[::1]:8787",
			"a.b-c.example",
		]) {
			expect(CwJoinOkFrame.safeParse({ ...ok, serverHost }).success).toBe(true);
		}
		for (const serverHost of ["", "Collab.example", "a/b", "a b", "x:y"]) {
			expect(CwJoinOkFrame.safeParse({ ...ok, serverHost }).success).toBe(
				false,
			);
		}
		const { serverHost: _, ...noHost } = ok;
		expect(CwJoinOkFrame.safeParse(noHost).success).toBe(true);
		expect(
			CwJoinedFrame.safeParse({
				t: "cw_joined",
				windowId,
				msgA: new Uint8Array(40),
				typerDeviceId: deviceId,
				typerHandle: "bob",
				serverHost: "collab.example",
			}).success,
		).toBe(true);
		expect(
			CwDoneFrame.safeParse({
				t: "cw_done",
				windowId,
				peerDeviceId: deviceId,
				sameAccountHint: false,
				peerHandle: "bob",
				serverHost: "collab.example",
			}).success,
		).toBe(true);
	});

	test("hook reasons are sanitized to the cw_failed message rules", () => {
		const windowId = newId();
		const valid = (message: string) =>
			CwFailedFrame.safeParse({
				t: "cw_failed",
				windowId,
				reason: "denied",
				message,
			}).success;
		const inputs = [
			"\u00e4".repeat(150),
			"a\u0000b\u001b[31mc\u007f\u009bd",
			"line\nbreak\ttab\u2028sep",
			"zero\u200bwidth\u202ebidi",
			`${"x".repeat(199)}\u{1f600}`,
			"lone \ud800 surrogate",
			"x".repeat(10_000),
		];
		for (const input of inputs) {
			const out = sanitizeConnectMessage(input);
			expect(valid(out)).toBe(true);
			expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(200);
		}
		expect(sanitizeConnectMessage("\u00e4".repeat(150))).toBe(
			"\u00e4".repeat(100),
		);
		expect(sanitizeConnectMessage("a\u0000b\nc")).toBe("a b c");
		// Cut on a code point boundary, never inside a surrogate pair.
		expect(sanitizeConnectMessage(`${"x".repeat(199)}\u{1f600}`)).toBe(
			"x".repeat(199),
		);
		expect(sanitizeConnectMessage("not in your organization")).toBe(
			"not in your organization",
		);
	});
});

describe("group connect windows", () => {
	test("CI binds the group; data AAD binds window, group and direction", () => {
		const a = groupConnectCi(
			"bob#25",
			"AAAAAAAAAAAAAAAAAAAAAA",
			"BBBBBBBBBBBBBBBBBBBBBA",
			"0190f0aa-0000-7000-8000-000000000001",
		);
		const b = groupConnectCi(
			"bob#25",
			"AAAAAAAAAAAAAAAAAAAAAA",
			"BBBBBBBBBBBBBBBBBBBBBA",
			"0190f0aa-0000-7000-8000-000000000002",
		);
		expect(a).not.toEqual(b);
		expect(a).not.toEqual(
			connectCi("bob#25", "AAAAAAAAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBBBBBBBA"),
		);
		expect(() =>
			groupConnectCi(
				"bob#25",
				"AAAAAAAAAAAAAAAAAAAAAA",
				"BBBBBBBBBBBBBBBBBBBBBA",
				"x",
			),
		).toThrow(RangeError);
		const w = "0190f0aa-0000-7000-8000-000000000003";
		const g = "0190f0aa-0000-7000-8000-000000000001";
		expect(groupConnectDataAad(w, g, "owner")).not.toEqual(
			groupConnectDataAad(w, g, "typer"),
		);
		expect(
			ConnectClientFrame.safeParse({
				t: "cw_open",
				routingCode: "bob#25",
				groupId: g,
			}).success,
		).toBe(true);
		expect(
			ConnectClientFrame.safeParse({
				t: "cw_data",
				windowId: w,
				data: new Uint8Array(1),
			}).success,
		).toBe(true);
		expect(
			ConnectClientFrame.safeParse({
				t: "cw_data",
				windowId: w,
				data: new Uint8Array(32 * 1024 + 1),
			}).success,
		).toBe(false);
	});
});
