import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CryptoError, sign, verify } from "@collab-mcp/crypto";
import { createKeystore } from "../keystore/keystore.ts";
import { NetError } from "../net/errors.ts";
import { openStore, type Store } from "../store/store.ts";
import { openClientSession } from "./session.ts";

let root: string;
let store: Store;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "collab-close-"));
	store = await openStore({ dataDir: join(root, "d") });
});
afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

function open() {
	return openClientSession({
		store,
		keystore: createKeystore({ dataDir: store.dataDir, fileOnly: true }),
		instanceId: "close-test",
		interactive: false,
	});
}

function netCode(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (e) {
		return e instanceof NetError ? e.code : `other: ${String(e)}`;
	}
	return undefined;
}

describe("closing a client session", () => {
	test("wipes the device keys and refuses further use with a defined error", async () => {
		const session = await open();
		const message = new TextEncoder().encode("m");
		const { signing } = session.device.publicKeys;
		expect(verify(signing, message, sign(session.device.keys, message))).toBe(
			true,
		);

		session.close();
		// The private keys are gone from memory; the public record stays.
		expect(() => sign(session.device.keys, message)).toThrow(CryptoError);
		expect(session.device.publicKeys.signing).toEqual(signing);
		// Entry points fail with a session error, not somewhere inside crypto.
		expect(netCode(() => session.connect())).toBe("stopped");
		await expect(session.login()).rejects.toMatchObject({ code: "stopped" });
		// Calls that would sign refuse the same way, and before any local change.
		await expect(session.ensureRegistered()).rejects.toMatchObject({
			code: "stopped",
		});
		await expect(session.removeContact("x".repeat(22))).rejects.toMatchObject({
			code: "stopped",
		});
		await expect(
			session.sendMessage({
				to: "x".repeat(22),
				text: "hi",
				deliveryClass: "durable",
			}),
		).rejects.toMatchObject({ code: "stopped" });
		// Closing again is harmless.
		session.close();
	});

	test("another session of the same device is unaffected", async () => {
		const first = await open();
		const second = await open();
		first.close();
		const message = new TextEncoder().encode("m");
		expect(
			verify(
				second.device.publicKeys.signing,
				message,
				sign(second.device.keys, message),
			),
		).toBe(true);
		second.close();
	});
});
