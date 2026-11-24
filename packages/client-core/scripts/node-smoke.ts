// Smoke test for the Node driver (node:sqlite). Runs in CI. Needs Node 22.18+
// (type stripping on by default); from the repository root:
//   bun run smoke:node
// or: node packages/client-core/scripts/node-smoke.ts

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createKeystore,
	createNotificationClaim,
	openClientSession,
	openDevice,
	openStore,
	storeStatus,
} from "../src/index.ts";

if (typeof process.versions.bun === "string") {
	throw new Error("run this script with node, not bun");
}

const dir = mkdtempSync(join(tmpdir(), "collab-node-smoke-"));
try {
	const store = await openStore({ dataDir: join(dir, "data") });
	if (store.db.driver !== "node") throw new Error("expected the node driver");
	const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
	const first = await openDevice(store, keystore);
	const second = await openDevice(store, keystore);
	if (!first.created || second.created) throw new Error("device created twice");
	if (first.deviceId !== second.deviceId) throw new Error("device id changed");
	if (!/^[0-9a-f]{32}$/.test(first.keyRef)) throw new Error("bad key ref");
	if (first.keyStorageWarning !== "keychain disabled") {
		throw new Error("file fallback not recorded");
	}
	// A sync transaction on the shared connection still works after creation.
	store.db.transaction((tx) =>
		tx.prepare("INSERT INTO notifications_sent VALUES (?, ?)").run("tx", 1),
	);
	const claim = createNotificationClaim(store);
	if (!(await claim("n1")) || (await claim("n1"))) {
		throw new Error("notification claim did not dedup");
	}
	const status = storeStatus(store);
	if (status.warnings.length !== 1) throw new Error("expected one warning");
	store.close();

	const reopened = await openStore({ dataDir: join(dir, "data") });
	const again = await openDevice(reopened, keystore);
	if (again.deviceId !== first.deviceId) throw new Error("device id changed");

	// Networking under Node: global WebSocket, node:http loopback listener.
	if (typeof globalThis.WebSocket !== "function") {
		throw new Error("no global WebSocket");
	}
	const discovery = {
		protocolVersions: [1],
		controlPlaneMode: "builtin",
		issuer: "http://127.0.0.1:1",
		authorizationEndpoint: "http://127.0.0.1:1/auth/authorize",
		tokenEndpoint: "http://127.0.0.1:1/auth/token",
		jwksUri: "http://127.0.0.1:1/.well-known/jwks.json",
	};
	const session = await openClientSession({
		store: reopened,
		keystore,
		instanceId: "01900000-0000-7000-8000-000000000001",
		interactive: false,
		fetch: (async () => Response.json(discovery)) as unknown as typeof fetch,
	});
	const handle = await session.login({ serverUrl: "http://127.0.0.1:1" });
	// A forged callback is refused and the login keeps waiting until cancelled.
	const cb = await fetch(`${handle.redirectUri}?code=x&state=wrong`);
	handle.cancel();
	const err = await handle.result.catch((e: { code?: string }) => e);
	if (
		cb.status !== 400 ||
		(err as { code?: string }).code !== "login_cancelled"
	) {
		throw new Error("loopback login listener misbehaved");
	}
	session.close();
	reopened.close();

	console.log(
		`node-smoke ok: node ${process.version}, driver ${status.driver}, schema ${status.schemaVersion}, key storage ${status.keyStorage}, device ${status.deviceId}`,
	);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
