// The live runtime of one harness session (the MCP server process):
// device store, dispatcher (routed by default), this session as an instance,
// heartbeat, client session (connection, inbox, contacts), task engine and
// desktop notifier. Harness facts come from the HarnessProfile; user dialogs
// from the prompter the MCP layer passes in.

import {
	type ClientSession,
	type ClientSessionOptions,
	type ConnectPrompter,
	contentRetentionMs,
	createDeviceNotifier,
	createNotificationClaim,
	createTaskEngine,
	type Dispatcher,
	type DispatchItem,
	detectNotifier,
	effectiveSettings,
	heartbeatIntervalMs,
	type InstanceProfile,
	type Keystore,
	type Notifier,
	openClientSession,
	type Store,
	type TaskEngine,
	type TaskEngineOptions,
	type TaskHandle,
	type UserPrompter,
	type Workspace,
} from "@collab-mcp/client-core";
import { newId } from "@collab-mcp/protocol";
import type { Env, HarnessEnv, HarnessProfile } from "../harness.ts";
import { hookStateDir, writeConnectionMarker } from "../hooks/state.ts";
import {
	openConnectorDispatcher,
	openConnectorKeystore,
	openConnectorStore,
} from "./device.ts";

export type RuntimePrompter = UserPrompter & ConnectPrompter;

export interface RuntimeOptions {
	profile: HarnessProfile;
	env: Env;
	platform?: string;
	/** UUIDv7 of this process; a new one by default (one instance per process). */
	instanceId?: string;
	/** Dialogs (elicitation in the MCP server). */
	prompter: RuntimePrompter;
	/** Whether this session can prompt the user (registered with the instance). */
	canPrompt: boolean;
	workspace: Workspace;
	/** Harness process id; default from the profile (none when it has none). */
	harnessPid?: number;
	/** Requested friendly name; default: the first workspace folder's name. */
	displayName?: string;
	now?: () => number;
	/** Desktop notifier; default: the OS notifier with the device claim. */
	notifier?: Notifier | null;
	/** Client session tuning (tests). */
	sessionOptions?: Partial<
		Pick<
			ClientSessionOptions,
			| "fetch"
			| "WebSocket"
			| "backoff"
			| "deviceName"
			| "pingIntervalMs"
			| "pongTimeoutMs"
			| "sendTimeoutMs"
			| "connectTuning"
		>
	>;
	engineOptions?: Partial<
		Pick<
			TaskEngineOptions,
			"frameTimeoutMs" | "pollIntervalMs" | "heartbeatIntervalMs"
		>
	>;
	/** Heartbeat / dispatcher tick interval; default from the dispatch settings. */
	heartbeatMs?: number;
	/**
	 * How often dispatcher events written by other processes are picked up
	 * (`poll()`, e.g. for channel pushes). Default 2000 ms.
	 */
	pollMs?: number;
}

export interface ConnectorRuntime {
	readonly harness: HarnessProfile;
	readonly env: HarnessEnv;
	/** The harness's hook state folder in the data dir (hookStateDir). */
	readonly stateDir: string;
	readonly store: Store;
	readonly keystore: Keystore;
	readonly dispatcher: Dispatcher;
	readonly session: ClientSession;
	readonly engine: TaskEngine;
	readonly instanceId: string;
	/** Open task handles of this process, by task id. */
	readonly handles: Map<string, TaskHandle>;
	/** The current registration (undefined after a failed registration). */
	readonly profile: InstanceProfile | undefined;
	readonly canPrompt: boolean;
	/**
	 * True once a newer process of the same harness session took over
	 * (after this one timed out): it no longer heartbeats or re-registers.
	 */
	readonly superseded: boolean;
	/** Re-registers with another "can prompt" value (e.g. headless detected). */
	setCanPrompt(canPrompt: boolean): void;
	/** Re-registers with a new workspace (roots changed). */
	setWorkspace(workspace: Workspace): void;
	/**
	 * Binds this instance to a harness session learned after start (from a
	 * tool call). Re-registers when it changes. Never throws.
	 */
	bindHarnessSession(sessionId: string): void;
	/** The harness session id this instance holds, if any. */
	readonly harnessSessionId: string | undefined;
	/**
	 * Stops taking items for good (a helper process of a session, e.g. a
	 * subagent thread): unregisters the instance; tools keep working.
	 */
	retire(reason: string): void;
	/** Why the instance retired, if it did. */
	readonly retired: string | undefined;
	/** Connects to the server when the device is logged in. Never throws. */
	connectIfLoggedIn(): Promise<boolean>;
	/** Items assigned to this instance and not yet claimed or done. */
	pending(options?: { includeAcknowledged?: boolean }): DispatchItem[];
	/** Recent warnings (connection, contact sync, heartbeat), newest last. */
	warnings(): string[];
	/**
	 * Items this process acked and dropped unopened since it started, by
	 * reason (removed contact, unverified, needs reconnecting, ...). Counts
	 * only: their content was never decrypted or stored.
	 */
	dropped(): Readonly<Record<string, number>>;
	/** Unregisters, releases task leases, disconnects, closes the store. */
	close(): Promise<void>;
}

const MAX_WARNINGS = 20;

export async function openRuntime(
	options: RuntimeOptions,
): Promise<ConnectorRuntime> {
	const harness = options.profile;
	const env = harness.readEnv(options.env);
	const platform = options.platform ?? process.platform;
	const now = options.now ?? Date.now;
	const instanceId = options.instanceId ?? newId();
	const store = await openConnectorStore(options.env, platform);
	try {
		return await build(store);
	} catch (error) {
		store.close();
		throw error;
	}

	async function build(store: Store): Promise<ConnectorRuntime> {
		const keystore = openConnectorKeystore(store, options.env, platform);
		const stateDir = hookStateDir(store.dataDir, harness.id);
		const recent: string[] = [];
		const warn = (message: string) => {
			recent.push(message);
			if (recent.length > MAX_WARNINGS) recent.shift();
		};
		const dispatcher = openConnectorDispatcher(store, {
			now,
			onListenerError: (e) => warn(`dispatcher listener: ${errorName(e)}`),
		});
		let notifier: Notifier | undefined;
		if (options.notifier !== undefined) {
			notifier = options.notifier ?? undefined;
		} else if (env.desktopNotifications) {
			notifier = createDeviceNotifier({
				notifier: detectNotifier({ platform, env: { ...options.env } }),
				claim: createNotificationClaim(store),
			});
		}
		const session = await openClientSession({
			store,
			keystore,
			instanceId,
			interactive: options.canPrompt,
			dispatcher,
			connectPrompter: options.prompter,
			now,
			env: { ...options.env },
			...(notifier ? { notifier } : {}),
			...options.sessionOptions,
		});
		const dropped: Record<string, number> = {};
		// Tells this session's hooks whether tools that need the server work
		// (hooks/state.ts, connection marker). Best effort.
		const markConnection = () => {
			try {
				writeConnectionMarker(
					stateDir,
					instanceId,
					session.state === "connected",
					now(),
				);
			} catch (error) {
				warn(`connection marker: ${errorName(error)}`);
			}
		};
		markConnection();
		session.subscribe((event) => {
			if (event.type === "state") markConnection();
			if (event.type === "warning") warn(event.message);
			if (event.type === "dropped") {
				const reason = event.outcome.reason;
				dropped[reason] = (dropped[reason] ?? 0) + 1;
			}
		});
		const engine = createTaskEngine({
			session,
			store,
			prompter: options.prompter,
			dispatcher,
			now,
			contentRetentionMs: contentRetentionMs(options.env),
			...options.engineOptions,
		});
		engine.subscribe((event) => {
			if (event.type === "warning") warn(event.message);
		});

		const ppid = options.harnessPid ?? harness.harnessPid?.();
		const harnessPid =
			ppid !== undefined &&
			Number.isInteger(ppid) &&
			ppid > 1 &&
			ppid <= 2 ** 31 - 1
				? ppid
				: undefined;
		let canPrompt = options.canPrompt;
		let workspace = options.workspace;
		let profile: InstanceProfile | undefined;
		// The harness session id this instance holds. Hooks may move a newer
		// one to it (after /clear); a newer process of the same session (after
		// an MCP reconnect) takes it away: the newest registration wins.
		let sessionId = env.sessionId;
		// The last session id this instance held (kept after losing it).
		let lastSessionId = env.sessionId;
		let superseded = false;
		let retired: string | undefined;
		const heldByOther = (sid: string) =>
			dispatcher
				.listInstances()
				.some((i) => i.instanceId !== instanceId && i.harnessSessionId === sid);
		const register = (initial = false) => {
			if (superseded || retired !== undefined) return;
			if (!initial) {
				const own = dispatcher
					.listInstances()
					.find((i) => i.instanceId === instanceId);
				if (own?.harnessSessionId) {
					sessionId = own.harnessSessionId;
					lastSessionId = sessionId;
				} else {
					// Taken by a newer registration: do not take it back.
					sessionId =
						lastSessionId && !heldByOther(lastSessionId)
							? lastSessionId
							: undefined;
				}
			}
			profile = dispatcher.register({
				instanceId,
				workspace,
				canPrompt,
				acceptsUnattendedTasks: env.acceptsUnattendedTasks,
				harness: harness.id,
				...(sessionId ? { harnessSessionId: sessionId } : {}),
				...(harnessPid ? { harnessPid } : {}),
				...(options.displayName ? { displayName: options.displayName } : {}),
			});
		};
		register(true);

		const interval =
			options.heartbeatMs ??
			heartbeatIntervalMs(effectiveSettings(store.db).staleAfterMs);
		let stopped = false;
		const beat = () => {
			if (stopped || superseded || retired !== undefined) return;
			markConnection();
			try {
				if (!dispatcher.heartbeat(instanceId)) {
					// Gone (timed out). When a newer process of this session holds
					// its session id, this one is stale: stop instead of coming back.
					if (lastSessionId && heldByOther(lastSessionId)) {
						superseded = true;
						clearInterval(timer);
						warn(
							`superseded: a newer process of this ${harness.texts.name} session registered; this one no longer takes items`,
						);
						return;
					}
					register();
				}
				dispatcher.tick();
			} catch (error) {
				warn(`heartbeat: ${errorName(error)}`);
			}
		};
		const timer = setInterval(beat, interval);
		(timer as { unref?: () => void }).unref?.();
		const poller = setInterval(() => {
			if (stopped) return;
			try {
				dispatcher.poll();
			} catch (error) {
				warn(`dispatcher poll: ${errorName(error)}`);
			}
		}, options.pollMs ?? 2000);
		(poller as { unref?: () => void }).unref?.();

		const runtime: ConnectorRuntime = {
			harness,
			env,
			stateDir,
			store,
			keystore,
			dispatcher,
			session,
			engine,
			instanceId,
			handles: new Map(),
			get profile() {
				return profile;
			},
			get canPrompt() {
				return canPrompt;
			},
			get superseded() {
				return superseded;
			},
			get retired() {
				return retired;
			},
			get harnessSessionId() {
				return sessionId;
			},
			bindHarnessSession(next) {
				if (next === sessionId || retired !== undefined) return;
				sessionId = next;
				lastSessionId = next;
				try {
					// With this id (a newer registration of it elsewhere loses it).
					register(true);
				} catch (error) {
					warn(`bind session: ${errorName(error)}`);
				}
			},
			retire(reason) {
				if (retired !== undefined) return;
				retired = reason;
				try {
					dispatcher.unregister(instanceId);
				} catch (error) {
					warn(`retire: ${errorName(error)}`);
				}
			},
			setCanPrompt(value) {
				if (value === canPrompt) return;
				canPrompt = value;
				try {
					register();
				} finally {
					// The server learns the flag from the connection's hello.
					session.setInteractive(value);
				}
			},
			setWorkspace(next) {
				workspace = next;
				register();
			},
			async connectIfLoggedIn() {
				try {
					if (!session.account().loggedIn) return false;
					await session.ensureRegistered();
					session.connect();
					return true;
				} catch (error) {
					warn(`connect: ${errorName(error)}`);
					return false;
				}
			},
			pending(opts = {}) {
				try {
					return dispatcher.pendingFor(instanceId, opts);
				} catch {
					return [];
				}
			},
			warnings: () => [...recent],
			dropped: () => ({ ...dropped }),
			async close() {
				if (stopped) return;
				stopped = true;
				clearInterval(timer);
				clearInterval(poller);
				const handles = [...runtime.handles.values()];
				runtime.handles.clear();
				await Promise.allSettled(handles.map((h) => h.close()));
				try {
					engine.close();
				} catch {
					// closing continues
				}
				try {
					dispatcher.unregister(instanceId);
				} catch {
					// the store may be gone or newer; the instance then times out
				}
				session.close();
				store.close();
			},
		};
		return runtime;
	}
}

function errorName(error: unknown): string {
	if (error instanceof Error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? `${error.name} ${code}` : error.name;
	}
	return "error";
}
