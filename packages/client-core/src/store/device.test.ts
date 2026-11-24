import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CryptoError, sign, verify, WRAPPED_LENGTH } from "@collab-mcp/crypto";
import { KeystoreError } from "../keystore/errors.ts";
import { wrappingKeyFileName } from "../keystore/file.ts";
import { createKeystore } from "../keystore/keystore.ts";
import type { KeystoreBackend } from "../keystore/types.ts";
import { killWorkers, runWorkers, scaled } from "../testing/workers.ts";
import { closeDevice, openDevice, readDevice } from "./device.ts";
import { StoreError } from "./errors.ts";
import { MIGRATIONS } from "./migrations.ts";
import { createNotificationClaim } from "./notify-claim.ts";
import { storeStatus } from "./status.ts";
import { openStore } from "./store.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "collab-device-"));
});
afterEach(() => {
	killWorkers();
	rmSync(root, { recursive: true, force: true });
});

/** In-memory keychain standing in for the OS one, keyed by key reference. */
function memoryKeychain(): KeystoreBackend & {
	entries: Map<string, Uint8Array>;
} {
	const entries = new Map<string, Uint8Array>();
	return {
		entries,
		name: "macos-keychain",
		kind: "keychain",
		available: async () => true,
		store: async (key, ref) => {
			entries.set(ref, new Uint8Array(key));
		},
		load: async (ref) => {
			const v = entries.get(ref);
			if (!v) throw new KeystoreError("key_missing", "none");
			return new Uint8Array(v);
		},
		remove: async (ref) => {
			entries.delete(ref);
		},
	};
}

const keyFiles = (dir: string) =>
	readdirSync(dir).filter((f) => /^wrapping-[0-9a-f]{32}\.key$/.test(f));

describe("openDevice", () => {
	test("closeDevice wipes the private keys of one opened identity only", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		const a = await openDevice(store, keystore);
		const b = await openDevice(store, keystore);
		const msg = new TextEncoder().encode("hello");
		closeDevice(a);
		expect(() => sign(a.keys, msg)).toThrow(CryptoError);
		// The public record stays readable, and closing twice is harmless.
		expect(a.deviceId).toBe(b.deviceId);
		closeDevice(a);
		// Another handle of the same device, and a later open, are unaffected.
		expect(verify(a.publicKeys.signing, msg, sign(b.keys, msg))).toBe(true);
		const c = await openDevice(store, keystore);
		expect(verify(a.publicKeys.signing, msg, sign(c.keys, msg))).toBe(true);
		store.close();
	});

	test("creates once, then unwraps the same identity", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		expect(storeStatus(store).deviceId).toBeNull();

		const a = await openDevice(store, keystore);
		const b = await openDevice(store, keystore);
		expect(a.created).toBe(true);
		expect(b.created).toBe(false);
		expect(b.deviceId).toBe(a.deviceId);
		expect(a.deviceId).toHaveLength(22);
		expect(b.keyStorage).toBe("file");

		// The unwrapped handle is the same key pair.
		const msg = new TextEncoder().encode("hello");
		expect(verify(a.publicKeys.signing, msg, sign(b.keys, msg))).toBe(true);

		// Only the wrapped form is stored.
		const row = store.db.prepare("SELECT wrapped_keys FROM device").get();
		expect((row?.wrapped_keys as Uint8Array | undefined)?.length).toBe(
			WRAPPED_LENGTH,
		);

		expect(storeStatus(store)).toMatchObject({
			dataDir: store.dataDir,
			schemaVersion: MIGRATIONS.length,
			keyStorage: "file",
			deviceId: a.deviceId,
		});
		store.close();
	});

	test.skipIf(process.platform === "win32")(
		"wrapping key file is 0600",
		async () => {
			const store = await openStore({ dataDir: join(root, "d") });
			await openDevice(
				store,
				createKeystore({ dataDir: store.dataDir, fileOnly: true }),
			);
			const ref = readDevice(store)?.keyRef ?? "";
			const st = statSync(join(store.dataDir, wrappingKeyFileName(ref)));
			expect(st.mode & 0o777).toBe(0o600);
			expect(st.size).toBe(32);
			store.close();
		},
	);

	test("uses the keychain when it works and records it", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keychain = memoryKeychain();
		const keystore = createKeystore({ dataDir: store.dataDir, keychain });
		const a = await openDevice(store, keystore);
		expect(a.keyStorage).toBe("keychain");
		expect(keychain.entries.get(a.keyRef)).toHaveLength(32);
		expect(keychain.entries.size).toBe(1);
		expect(readDevice(store)?.keyStorage).toBe("keychain");
		expect(readDevice(store)?.keyStorageWarning).toBeNull();
		expect(storeStatus(store).warnings).toEqual([]);
		const b = await openDevice(store, keystore);
		expect(b.deviceId).toBe(a.deviceId);
		// Losing the keychain entry fails closed, never regenerates.
		keychain.entries.clear();
		await expect(openDevice(store, keystore)).rejects.toThrow(KeystoreError);
		expect(readDevice(store)?.deviceId).toBe(a.deviceId);
		store.close();
	});

	test("a wrong wrapping key fails closed", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keychain = memoryKeychain();
		const keystore = createKeystore({ dataDir: store.dataDir, keychain });
		const { keyRef } = await openDevice(store, keystore);
		keychain.entries.set(keyRef, new Uint8Array(32));
		await expect(openDevice(store, keystore)).rejects.toThrow();
		store.close();
	});

	test("a device row not matching its keys is rejected", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		await openDevice(store, keystore);
		store.db
			.prepare("UPDATE device SET signing_public_key = ?")
			.run(new Uint8Array(32).fill(7));
		const err = await openDevice(store, keystore).catch((e) => e);
		expect(err).toBeInstanceOf(StoreError);
		expect(err.code).toBe("device_corrupt");
		store.close();
	});

	test("keystore failure during creation leaves no device", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		const broken = {
			...keystore,
			saveWrappingKey: async () => {
				throw new KeystoreError("store_failed", "disk full");
			},
		};
		await expect(openDevice(store, broken)).rejects.toThrow("disk full");
		expect(readDevice(store)).toBeUndefined();
		expect(store.db.inTransaction).toBe(false);
		const ok = await openDevice(store, keystore);
		expect(ok.created).toBe(true);
		store.close();
	});
});

describe("openDevice hardening", () => {
	test("the key is found by the stored reference, not by the path", async () => {
		const real = join(root, "real");
		const store = await openStore({ dataDir: join(real, "d") });
		const keychain = memoryKeychain();
		const a = await openDevice(
			store,
			createKeystore({ dataDir: store.dataDir, keychain }),
		);
		store.close();
		expect(a.keyRef).toMatch(/^[0-9a-f]{32}$/);
		expect([...keychain.entries.keys()]).toEqual([a.keyRef]);

		// Same store reached through a symlinked parent.
		symlinkSync(real, join(root, "alias"));
		const viaLink = await openStore({ dataDir: join(root, "alias", "d") });
		expect(viaLink.dataDir).toBe(join(real, "d"));
		const b = await openDevice(
			viaLink,
			createKeystore({ dataDir: viaLink.dataDir, keychain }),
		);
		expect(b.created).toBe(false);
		expect(b.deviceId).toBe(a.deviceId);
		viaLink.close();
	});

	test("records and reports the file fallback", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		const a = await openDevice(store, keystore);
		expect(a.keyStorageWarning).toBe("keychain disabled");
		const again = await openDevice(store, keystore);
		expect(again.keyStorageWarning).toBe("keychain disabled");
		const status = storeStatus(store);
		expect(status.keyStorageWarning).toBe("keychain disabled");
		expect(status.warnings).toEqual([
			"wrapping key is in a file, not the OS keychain: keychain disabled",
		]);
		store.close();
	});

	test("readDevice checks the device id against the signing key", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		await openDevice(store, keystore);
		store.db
			.prepare("UPDATE device SET device_id = ?")
			.run("AAAAAAAAAAAAAAAAAAAAAA");
		const err = (() => {
			try {
				readDevice(store);
			} catch (e) {
				return e as StoreError;
			}
		})();
		expect(err).toBeInstanceOf(StoreError);
		expect(err?.code).toBe("device_corrupt");
		store.close();
	});

	test("writes from the same process during a slow creation are not swept in", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const slow = {
			...keystore,
			saveWrappingKey: async (key: Uint8Array, ref: string) => {
				await gate;
				// The keystore fails, so the device creation is abandoned.
				void key;
				void ref;
				throw new KeystoreError("store_failed", "disk full");
			},
		};
		const pending = openDevice(store, slow);
		await new Promise((r) => setTimeout(r, 10));
		const claim = createNotificationClaim(store);
		expect(await claim("n1")).toBe(true);
		store.db.transaction((tx) =>
			tx.prepare("INSERT INTO notifications_sent VALUES (?, ?)").run("n2", 1),
		);
		release();
		await expect(pending).rejects.toThrow("disk full");
		// Both writes persisted: the claim stays claimed.
		expect(await claim("n1")).toBe(false);
		expect(
			store.db.prepare("SELECT count(*) AS n FROM notifications_sent").get(),
		).toEqual({ n: 2 });
		store.close();
	});

	test("concurrent creation in one process keeps exactly one key", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		const results = await Promise.all([
			openDevice(store, keystore),
			openDevice(store, keystore),
			openDevice(store, keystore),
		]);
		expect(new Set(results.map((r) => r.deviceId)).size).toBe(1);
		expect(results.filter((r) => r.created)).toHaveLength(1);
		expect(keyFiles(store.dataDir)).toEqual([
			wrappingKeyFileName(results[0]?.keyRef ?? ""),
		]);
		store.close();
	});
});

const WORKER = new URL("./fixtures/race-worker.ts", import.meta.url).pathname;

/** A Node binary with node:sqlite and type stripping (22.18+), if any. */
function findNode(): string | undefined {
	const node = Bun.which("node");
	if (!node) return undefined;
	const r = spawnSync(node, ["--version"], { encoding: "utf8" });
	const m = /^v(\d+)\.(\d+)/.exec(r.stdout ?? "");
	if (!m) return undefined;
	const [major, minor] = [Number(m[1]), Number(m[2])];
	return major > 22 || (major === 22 && minor >= 18) ? node : undefined;
}
const NODE = findNode();

function runRaceWorkers(
	count: number,
	dataDir: string,
	args: string[],
	runtimes: string[] = [process.execPath],
): Promise<unknown[]> {
	return runWorkers(
		Array.from({ length: count }, (_, i) => ({
			runtime: runtimes[i % runtimes.length] ?? process.execPath,
			script: WORKER,
			args: [dataDir, ...args],
		})),
		{ barrier: true },
	);
}

describe("multi-process", () => {
	test(
		"processes racing on a new store create exactly one device",
		async () => {
			const dataDir = join(root, "shared");
			const results = (await runRaceWorkers(6, dataDir, ["device"])) as {
				deviceId: string;
				created: boolean;
			}[];
			const ids = new Set(results.map((r) => r.deviceId));
			expect(ids.size).toBe(1);
			expect(results.filter((r) => r.created)).toHaveLength(1);

			const store = await openStore({ dataDir });
			const n = store.db.prepare("SELECT count(*) AS n FROM device").get();
			expect(n).toEqual({ n: 1 });
			const keystore = createKeystore({ dataDir, fileOnly: true });
			const mine = await openDevice(store, keystore);
			expect(ids.has(mine.deviceId)).toBe(true);
			// Losers discarded their keys.
			expect(keyFiles(store.dataDir)).toEqual([
				wrappingKeyFileName(mine.keyRef),
			]);
			store.close();
		},
		scaled(60_000),
	);

	test.skipIf(!NODE)(
		"Bun and Node processes share one store",
		async () => {
			const dataDir = join(root, "mixed");
			const runtimes = [process.execPath, NODE ?? ""];
			const results = (await runRaceWorkers(
				4,
				dataDir,
				["device"],
				runtimes,
			)) as {
				deviceId: string;
				created: boolean;
				driver: string;
			}[];
			expect(new Set(results.map((r) => r.deviceId)).size).toBe(1);
			expect(results.filter((r) => r.created)).toHaveLength(1);
			expect(new Set(results.map((r) => r.driver))).toEqual(
				new Set(["bun", "node"]),
			);
			const ids = Array.from({ length: 30 }, (_, i) => `m-${i}`);
			const claims = (await runRaceWorkers(
				2,
				dataDir,
				["claim", ...ids],
				runtimes,
			)) as { won: string[] }[];
			const all = claims.flatMap((r) => r.won);
			expect(all.sort()).toEqual([...ids].sort());
		},
		scaled(60_000),
	);

	test(
		"notification claims dedup across processes",
		async () => {
			const dataDir = join(root, "shared");
			const ids = Array.from({ length: 40 }, (_, i) => `msg-${i}`);
			const results = (await runRaceWorkers(2, dataDir, ["claim", ...ids])) as {
				won: string[];
			}[];
			const all = results.flatMap((r) => r.won);
			expect(all.sort()).toEqual([...ids].sort());
			expect(new Set(all).size).toBe(ids.length);
		},
		scaled(60_000),
	);
});
