// Test fixture (not part of the public API): a device store in a temp dir
// with a contact, a registered harness session and helpers to deliver
// items the way the receiver does (inbox insert + dispatcher receive).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type ReceivePolicy } from "@collab-mcp/client-core";
import {
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
} from "@collab-mcp/crypto";
import { type ItemPayload, newId } from "@collab-mcp/protocol";
import { type DeviceView, deviceViewOf } from "../hooks/store.ts";

export const SESSION_ID = "6a1c2a8e-test-session";
export const SECRET = "SECRET-CONTENT-must-never-appear";

const ALLOW: ReceivePolicy = { effect: "allow", resultCheck: false };
const ASK: ReceivePolicy = { effect: "ask", resultCheck: false };

export interface TestDevice {
	root: string;
	dataDir: string;
	/** The harness's hook state folder (view.stateDir). */
	stateDir: string;
	env: Record<string, string>;
	view: DeviceView;
	clock: { t: number };
	instanceId: string;
	/** Contact device ids by local name. */
	contacts: Record<string, string>;
	/** With `serverNameOnly` the name is the contact's own (untrusted) display name. */
	addContact(name: string, options?: { serverNameOnly?: boolean }): string;
	deliver(
		from: string,
		kind: "message" | "task" | "signal",
		options?: { approval?: boolean },
	): { itemId: string; senderDeviceId: string };
	close(): void;
}

export interface TestDeviceOptions {
	/** Harness id of the view and the registered instance (default "test-harness"). */
	harnessId?: string;
	/** Session id of the registered instance (default SESSION_ID). */
	sessionId?: string;
}

export async function testDevice(
	options: TestDeviceOptions = {},
): Promise<TestDevice> {
	const harnessId = options.harnessId ?? "test-harness";
	const root = mkdtempSync(join(tmpdir(), "collab-cc-"));
	const dataDir = join(root, "data");
	const clock = { t: Date.now() };
	const store = await openStore({ dataDir });
	const view = deviceViewOf(store, { harnessId, now: () => clock.t });
	const instanceId = newId();
	view.dispatcher.register({
		instanceId,
		canPrompt: true,
		harness: harnessId,
		harnessSessionId: options.sessionId ?? SESSION_ID,
		workspace: { folders: [root] },
	});
	const contacts: Record<string, string> = {};
	const device: TestDevice = {
		root,
		dataDir,
		stateDir: view.stateDir,
		env: { COLLAB_DATA_DIR: dataDir },
		view,
		clock,
		instanceId,
		contacts,
		addContact(name, options = {}) {
			const pub = devicePublicKeys(generateDeviceKeys());
			const deviceId = deviceIdFromSigningKey(pub.signing);
			view.contacts.pinVerified({
				deviceId,
				signingPublicKey: pub.signing,
				encryptionPublicKey: pub.encryption,
				...(options.serverNameOnly
					? { serverDisplayName: name }
					: { localName: name }),
			});
			contacts[name] = deviceId;
			return deviceId;
		},
		deliver(from, kind, options = {}) {
			const itemId = newId();
			const threadId = newId();
			const approval = kind === "task" && options.approval === true;
			const payload: ItemPayload =
				kind === "message"
					? { kind: "message", threadId, text: SECRET }
					: kind === "signal"
						? {
								kind: "signal",
								threadId,
								data: { type: "test.status", body: `"${SECRET}"` },
							}
						: {
								kind: "task_request",
								taskId: newId(),
								threadId,
								title: SECRET,
								instructions: SECRET,
								deliveryClass: "durable",
							};
			store.db.transaction((tx) => {
				view.inbox.insert(
					tx,
					{
						senderDeviceId: from,
						itemId,
						payload,
						deliveryClass: "durable",
						createdMs: clock.t,
						policyEffect: approval ? "ask" : "allow",
						policyResultCheck: false,
						needsDialog: approval,
					},
					clock.t,
				);
			});
			view.dispatcher.receive(
				{
					itemId,
					threadId,
					// Signals are dispatched like messages.
					kind: kind === "signal" ? "message" : kind,
					senderDeviceId: from,
				},
				approval ? ASK : ALLOW,
			);
			return { itemId, senderDeviceId: from };
		},
		close() {
			try {
				view.close();
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	};
	return device;
}
