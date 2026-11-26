import {
	type AccountStatus,
	accountStatus,
	closeDevice,
	createContactBook,
	createDispatcher,
	type DispatchMode,
	type KeystoreStatus,
	keystoreStatus,
	openDevice,
	readDispatchSettings,
	type StoreStatus,
	storeStatus,
} from "@collab-mcp/client-core";
import type { Command } from "../command.ts";
import { createCliKeystore, openCliStore, toCliError } from "../device.ts";
import { CLI_VERSION } from "../version.ts";
import { pauseStatus, pauseStatusText } from "./pause.ts";

export interface StatusReport {
	version: string;
	store: Omit<
		StoreStatus,
		"warnings" | "keyStorage" | "keyStorageWarning" | "deviceId"
	>;
	device: {
		id: string;
		/** True when this run created the device (first run). */
		created: boolean;
		createdAt: number;
		keyStorage: StoreStatus["keyStorage"];
		keyStorageWarning: string | null;
	};
	/** Where a new key would be stored on this machine right now. */
	keystore: KeystoreStatus;
	dispatch: {
		/** Stored per-device mode; null when unset (each connector uses its default). */
		mode: DispatchMode | null;
	};
	/** What is paused: the whole device (since), and paused running sessions. */
	paused: ReturnType<typeof pauseStatus>;
	account: AccountStatus;
	/**
	 * Whether contacts vouched for by the control plane are trusted (the
	 * effective setting), and whether COLLAB_TRUST_CONTROL_PLANE_VOUCHES
	 * fixes it.
	 */
	trustControlPlaneVouches: { on: boolean; pinned: boolean };
	warnings: string[];
}

function accountLine(a: AccountStatus): string {
	if (!a.serverUrl) return 'not logged in (run "collab login --server <url>")';
	if (a.loginRequired)
		return `${a.serverUrl}: login expired (run "collab login")`;
	if (!a.loggedIn) return `${a.serverUrl}: not logged in (run "collab login")`;
	return `${a.accountId ?? "?"} on ${a.serverUrl}${a.deviceRegistered ? "" : " (device not registered)"}`;
}

function textReport(r: StatusReport): string[] {
	const lines: string[] = [];
	if (r.device.created) {
		lines.push(
			"Created a new device identity for this machine (first run).",
			"",
		);
	}
	lines.push(
		`collab ${r.version}`,
		`Device:      ${r.device.id}`,
		`Data dir:    ${r.store.dataDir}`,
		`Database:    ${r.store.dbPath} (schema ${r.store.schemaVersion}, driver ${r.store.driver})`,
		`Device key:  ${
			r.device.keyStorage === "keychain"
				? "OS keychain"
				: "owner-only file (not the OS keychain)"
		}`,
		`Keychain:    ${
			r.keystore.kind === "keychain"
				? `available (${r.keystore.backend})`
				: `not used (${r.keystore.reason ?? "unavailable"})`
		}`,
		`Dispatch:    ${r.dispatch.mode ?? "not set (each connector uses its default)"}`,
		`Account:     ${accountLine(r.account)}`,
		`Paused:      ${pauseStatusText(r.paused)}`,
		`Vouches:     ${r.trustControlPlaneVouches.on ? "trusted (contacts the control plane links are used without a code)" : "not trusted (only contacts connected with a code)"}${r.trustControlPlaneVouches.pinned ? " (set by COLLAB_TRUST_CONTROL_PLANE_VOUCHES)" : ""}`,
	);
	if (r.warnings.length) {
		lines.push("", "Warnings:", ...r.warnings.map((w) => `  - ${w}`));
	}
	return lines;
}

export const statusCommand: Command = {
	name: "status",
	summary: "Show the device, its store and key storage",
	description:
		"Opens the device store and the device identity, creating both on the first run.",
	async run(ctx) {
		const store = await openCliStore(ctx);
		try {
			const keystore = createCliKeystore(ctx, store);
			let created: boolean;
			let createdAt: number;
			let keystoreNow: KeystoreStatus;
			try {
				const device = await openDevice(store, keystore);
				created = device.created;
				createdAt = device.createdAt;
				// Only the public record is reported: drop the private keys at once.
				closeDevice(device);
				keystoreNow = await keystoreStatus(keystore);
			} catch (error) {
				throw toCliError(error);
			}
			const st = storeStatus(store);
			const contacts = createContactBook(store, { env: ctx.env });
			if (st.deviceId === null) throw new Error("device missing after open");
			const report: StatusReport = {
				version: CLI_VERSION,
				store: {
					dataDir: st.dataDir,
					dbPath: st.dbPath,
					driver: st.driver,
					schemaVersion: st.schemaVersion,
					codeSchemaVersion: st.codeSchemaVersion,
				},
				device: {
					id: st.deviceId,
					created,
					createdAt,
					keyStorage: st.keyStorage,
					keyStorageWarning: st.keyStorageWarning,
				},
				keystore: keystoreNow,
				dispatch: { mode: readDispatchSettings(store.db).mode ?? null },
				paused: pauseStatus(createDispatcher({ store, defaultMode: "routed" })),
				account: accountStatus(store),
				trustControlPlaneVouches: {
					on: contacts.trustsControlPlaneVouches(),
					pinned: contacts.trustVouchesPinned(),
				},
				warnings: st.warnings,
			};
			ctx.out.result(report, () => textReport(report));
			return 0;
		} finally {
			store.close();
		}
	},
};
