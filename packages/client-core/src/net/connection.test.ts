import { describe, expect, test } from "bun:test";
import {
	deviceIdFromSigningKey,
	devicePublicKeys,
	disposeDeviceKeys,
	generateDeviceKeys,
} from "@collab-mcp/crypto";
import {
	decodeFrame,
	encodeFrame,
	newId,
	type OutgoingFrame,
	type RawFrame,
	verifyConnectChallenge,
} from "@collab-mcp/protocol";
import type { TokenManager } from "../auth/tokens.ts";
import {
	type ConnectionEvent,
	type ConnectionOptions,
	createConnection,
} from "./connection.ts";

const keys = generateDeviceKeys();
const pub = devicePublicKeys(keys);
const deviceId = deviceIdFromSigningKey(pub.signing);
const SERVER = "http://127.0.0.1:9";

type Script = (sock: FakeSocket, frame: RawFrame) => void;

/** Minimal WebSocket stand-in driven by a per-test server script. */
class FakeSocket extends EventTarget {
	static OPEN = 1;
	static instances: FakeSocket[] = [];
	static script: Script = () => {};
	readyState = 0;
	binaryType = "blob";
	sent: RawFrame[] = [];
	readonly url: string;
	constructor(url: string) {
		super();
		this.url = url;
		FakeSocket.instances.push(this);
		setTimeout(() => {
			this.readyState = 1;
			this.dispatchEvent(new Event("open"));
		}, 0);
	}
	send(data: Uint8Array) {
		const f = decodeFrame(data);
		this.sent.push(f);
		FakeSocket.script(this, f);
	}
	reply(frame: OutgoingFrame) {
		const bytes = encodeFrame(frame);
		const ev = new MessageEvent("message", {
			data: bytes.buffer.slice(
				bytes.byteOffset,
				bytes.byteOffset + bytes.byteLength,
			),
		});
		setTimeout(() => this.dispatchEvent(ev), 0);
	}
	serverClose(code: number) {
		this.readyState = 3;
		setTimeout(
			() =>
				this.dispatchEvent(
					Object.assign(new Event("close"), { code, reason: "" }),
				),
			0,
		);
	}
	close() {
		this.readyState = 3;
	}
}

const nonce = new Uint8Array(32).fill(7);
/** A server that completes the handshake. */
const happy: Script = (sock, f) => {
	if (f.t === "hello") sock.reply({ t: "challenge", nonce, serverId: SERVER });
	if (f.t === "auth")
		sock.reply({ t: "welcome", version: 1, deviceId, pending: 0 });
};

function tokens(list: string[] = ["t1", "t2", "t3"]) {
	const calls: Array<string | undefined> = [];
	let i = 0;
	const m: TokenManager = {
		async getAccessToken(o = {}) {
			calls.push(o.staleToken);
			if (o.staleToken !== undefined) i++;
			return list[Math.min(i, list.length - 1)] ?? "t";
		},
	};
	return { m, calls };
}

function conn(script: Script, extra: Partial<ConnectionOptions> = {}) {
	FakeSocket.instances = [];
	FakeSocket.script = script;
	const events: ConnectionEvent[] = [];
	const t = tokens();
	const c = createConnection({
		serverUrl: SERVER,
		deviceId,
		keys,
		instanceId: newId(),
		interactive: true,
		tokens: t.m,
		onDeliver: async () => {},
		WebSocket: FakeSocket as unknown as typeof WebSocket,
		backoff: { initialMs: 5, maxMs: 20 },
		...extra,
	});
	c.subscribe((e) => events.push(e));
	return { c, events, tokens: t };
}

const until = async (fn: () => boolean) => {
	const end = Date.now() + 2000;
	while (!fn()) {
		if (Date.now() > end) throw new Error("timeout");
		await new Promise((r) => setTimeout(r, 5));
	}
};

describe("connection", () => {
	test("handshake: hello with token and instance, signed challenge, welcome", async () => {
		const { c } = conn(happy);
		c.start();
		await c.waitConnected(1000);
		const sock = FakeSocket.instances[0] as FakeSocket;
		const [hello, auth] = sock.sent as [RawFrame, RawFrame];
		expect(hello).toMatchObject({
			t: "hello",
			token: "t1",
			deviceId,
			interactive: true,
		});
		expect(
			verifyConnectChallenge(
				pub.signing,
				{ serverId: SERVER, nonce },
				deviceId,
				hello.instanceId as string,
				auth.signature as Uint8Array,
			),
		).toBe(true);
		c.stop();
	});

	test("keys that cannot sign stop the connection instead of reconnecting", async () => {
		const wiped = generateDeviceKeys();
		disposeDeviceKeys(wiped);
		const { c } = conn(happy, { keys: wiped });
		c.start();
		await until(() => c.state === "stopped");
		expect(c.stopReason).toBe("keys_unavailable");
		expect(FakeSocket.instances).toHaveLength(1);
	});

	test("4426 stops with the upgrade reason", async () => {
		const { c, events } = conn((sock, f) => {
			if (f.t === "hello") sock.serverClose(4426);
		});
		c.start();
		await until(() => c.state === "stopped");
		expect(c.stopReason).toBe("unsupported_version");
		expect(
			events.some(
				(e) => e.type === "state" && e.stopReason === "unsupported_version",
			),
		).toBe(true);
		await expect(c.waitConnected(10)).rejects.toThrow(/upgrade/);
	});

	test("4401 refreshes the rejected token once; a second 4401 stops", async () => {
		const { c, tokens: t } = conn((sock, f) => {
			if (f.t === "hello") sock.serverClose(4401);
		});
		c.start();
		await until(() => c.state === "stopped");
		expect(c.stopReason).toBe("unauthorized");
		expect(t.calls).toEqual([undefined, "t1"]);
	});

	test("4401 after a welcome (token expired) reconnects with a refreshed token", async () => {
		let n = 0;
		const { c, tokens: t } = conn((sock, f) => {
			happy(sock, f);
			if (f.t === "auth" && n++ === 0)
				setTimeout(() => sock.serverClose(4401), 20);
		});
		c.start();
		await until(
			() => FakeSocket.instances.length === 2 && c.state === "connected",
		);
		expect(t.calls).toEqual([undefined, "t1"]);
		expect((FakeSocket.instances[1] as FakeSocket).sent[0]).toMatchObject({
			token: "t2",
		});
		c.stop();
	});

	test("4403 and 4409 stop; other codes reconnect with backoff", async () => {
		for (const [code, reason] of [
			[4403, "forbidden"],
			[4409, "replaced"],
		] as const) {
			const { c } = conn((sock, f) => {
				happy(sock, f);
				if (f.t === "auth") setTimeout(() => sock.serverClose(code), 10);
			});
			c.start();
			await until(() => c.state === "stopped");
			expect(c.stopReason).toBe(reason);
		}
		let n = 0;
		const { c } = conn((sock, f) => {
			happy(sock, f);
			if (f.t === "auth" && n++ < 2)
				setTimeout(() => sock.serverClose(1001), 10);
		});
		c.start();
		await until(
			() => FakeSocket.instances.length === 3 && c.state === "connected",
		);
		c.stop();
	});

	test("a challenge from another server id stops the connection", async () => {
		const { c } = conn((sock, f) => {
			if (f.t === "hello")
				sock.reply({ t: "challenge", nonce, serverId: "https://evil.example" });
		});
		c.start();
		await until(() => c.state === "stopped");
		expect(c.stopReason).toBe("server_mismatch");
		expect(
			(FakeSocket.instances[0] as FakeSocket).sent.map((f) => f.t),
		).toEqual(["hello"]);
	});

	test("send resolves on sent, rejects on error; durable sends wait for a reconnect", async () => {
		let drop = true;
		const { c } = conn((sock, f) => {
			happy(sock, f);
			if (f.t === "send") {
				if (f.ref === "bad")
					sock.reply({ t: "error", ref: "bad", code: "recipient_offline" });
				else if (drop) {
					drop = false;
					sock.serverClose(1006);
				} else
					sock.reply({
						t: "sent",
						ref: f.ref,
						itemId: f.ref,
						status: "queued",
					});
			}
		});
		c.start();
		await c.waitConnected(1000);
		const id = newId();
		const sent = await c.send(new Uint8Array([1]), id, {
			resendOnReconnect: true,
		});
		expect(sent).toMatchObject({ ref: id, status: "queued" });
		await c.waitConnected(1000);
		await expect(
			c.send(new Uint8Array([1]), "bad", { resendOnReconnect: false }),
		).rejects.toMatchObject({
			code: "send_failed",
			protocolCode: "recipient_offline",
		});
		c.stop();
		await expect(
			c.send(new Uint8Array([1]), "x", { resendOnReconnect: true }),
		).rejects.toMatchObject({ code: "stopped" });
	});

	test("a full delivery queue drops frames unacked and reconnects once drained", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const handled: number[] = [];
		const { c, events } = conn(
			(sock, f) => {
				happy(sock, f);
				if (f.t === "auth" && FakeSocket.instances.length === 1) {
					for (let i = 0; i < 5; i++) {
						sock.reply({
							t: "deliver",
							envelope: new Uint8Array([i]),
						} as never);
					}
				}
			},
			{
				maxQueuedDeliveries: 2,
				onDeliver: async (envelope) => {
					await gate;
					handled.push(envelope[0] ?? -1);
				},
			},
		);
		c.start();
		await c.waitConnected(1000);
		await until(() =>
			events.some(
				(e) => e.type === "warning" && e.message.includes("queue full"),
			),
		);
		expect(FakeSocket.instances).toHaveLength(1);
		release();
		await until(
			() => FakeSocket.instances.length === 2 && c.state === "connected",
		);
		expect(handled).toEqual([0, 1]);
		c.stop();
	});

	test("pings when idle and drops a connection that does not answer", async () => {
		const { c } = conn(happy, { pingIntervalMs: 20, pongTimeoutMs: 30 });
		c.start();
		await c.waitConnected(1000);
		await until(() => FakeSocket.instances.length >= 2);
		expect(
			(FakeSocket.instances[0] as FakeSocket).sent.some((f) => f.t === "ping"),
		).toBe(true);
		c.stop();
	});
});
