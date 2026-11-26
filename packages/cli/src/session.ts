// Shared plumbing of the networked commands: opening a client session on the
// device store, going online, waiting for queued deliveries, resolving
// contacts by name and describing their trust.

import {
	accountStatus,
	type ClientSession,
	type Contact,
	type ContactBook,
	isRemovedByPeer,
	isTrustedContact,
	openClientSession,
	removedByPeerText,
	type SessionEvent,
	type Store,
	UNVERIFIED_HINT,
} from "@collab-mcp/client-core";
import { newId } from "@collab-mcp/protocol";
import type { CliContext } from "./command.ts";
import { createCliKeystore, openCliStore, toCliError } from "./device.ts";
import { CliError, UsageError } from "./errors.ts";
import { agentEnvironmentVar, type CliPrompter } from "./prompt/terminal.ts";

/** Optional display name of this device for the server (default: host name). */
export const DEVICE_NAME_ENV = "COLLAB_DEVICE_NAME";

export const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;

export interface CliSession {
	readonly store: Store;
	readonly session: ClientSession;
	readonly prompter: CliPrompter;
	close(): void;
}

/**
 * Opens the device store and a client session (not connected yet). The
 * terminal prompter answers connect prompts; the session reports itself as
 * interactive only when that prompter can ask.
 */
export async function openCliSession(ctx: CliContext): Promise<CliSession> {
	const store = await openCliStore(ctx);
	try {
		const keystore = createCliKeystore(ctx, store);
		const prompter = ctx.prompter();
		const deviceName = ctx.env[DEVICE_NAME_ENV];
		const session = await openClientSession({
			store,
			keystore,
			instanceId: newId(),
			interactive: prompter.canPrompt(),
			connectPrompter: prompter,
			env: ctx.env,
			...(deviceName ? { deviceName } : {}),
		});
		let closed = false;
		return {
			store,
			session,
			prompter,
			close() {
				if (closed) return;
				closed = true;
				session.close();
				store.close();
			},
		};
	} catch (error) {
		store.close();
		throw toCliError(error);
	}
}

/** Longest wait for due receipts before a connected command exits. */
export const RECEIPT_FLUSH_ON_EXIT_MS = 3_000;

/**
 * Sends the receipts that are due (messages this command stored or showed,
 * and any left by earlier offline commands) while still connected: a CLI
 * process often exits before the session's own delayed flush runs. Best
 * effort and bounded; unsent receipts stay due for the next session.
 */
async function flushReceiptsBeforeExit(cs: CliSession): Promise<void> {
	if (cs.session.state !== "connected") return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			cs.session.flushReceipts(),
			new Promise((r) => {
				timer = setTimeout(r, RECEIPT_FLUSH_ON_EXIT_MS);
			}),
		]);
	} catch {
		// stays due
	} finally {
		clearTimeout(timer);
	}
}

/** Runs `fn` with a session and always closes it; client-core errors become CliErrors. */
export async function withCliSession<T>(
	ctx: CliContext,
	fn: (cs: CliSession) => Promise<T>,
): Promise<T> {
	const cs = await openCliSession(ctx);
	let ok = false;
	try {
		const result = await fn(cs);
		ok = true;
		return result;
	} catch (error) {
		throw toCliError(error);
	} finally {
		// Not after a failure or Ctrl-C: the receipts stay due for later.
		if (ok && !ctx.signal.aborted) await flushReceiptsBeforeExit(cs);
		cs.close();
	}
}

/** Throws unless this device is logged in and registered. */
export function requireLogin(cs: CliSession): void {
	const a = accountStatus(cs.store);
	if (!a.serverUrl || !a.loggedIn) {
		throw new CliError(
			"not_logged_in",
			a.loginRequired
				? 'the login expired or was revoked: run "collab login"'
				: 'not logged in: run "collab login --server <url>" first',
		);
	}
}

/** True when this device has a login (tokens) for a server. */
export function isLoggedIn(cs: CliSession): boolean {
	const a = accountStatus(cs.store);
	return a.serverUrl !== null && a.loggedIn;
}

/** Rejects with CliError("interrupted") when the signal fires first. */
export function abortable<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		// The abandoned promise may still reject (e.g. on close): not unhandled.
		promise.catch(() => {});
		return Promise.reject(interrupted());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(interrupted());
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(v) => {
				signal.removeEventListener("abort", onAbort);
				resolve(v);
			},
			(e) => {
				signal.removeEventListener("abort", onAbort);
				reject(e);
			},
		);
	});
}

export function interrupted(): CliError {
	return new CliError("interrupted", "interrupted");
}

/** Resolves when the signal fires (for commands that run until Ctrl-C). */
export function untilAborted(signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) =>
		signal.addEventListener("abort", () => resolve(), { once: true }),
	);
}

/**
 * Connects to the server and waits for the connection. Fails with a clear
 * message when the connection stops for good (login expired, device revoked).
 */
export async function goOnline(
	ctx: CliContext,
	cs: CliSession,
	timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<void> {
	requireLogin(cs);
	let stopMessage: string | undefined;
	const off = cs.session.subscribe((e) => {
		if (e.type === "state" && e.state === "stopped") {
			stopMessage = e.message ?? e.stopReason;
		}
	});
	try {
		cs.session.connect();
		await abortable(cs.session.waitConnected(timeoutMs), ctx.signal);
	} catch (error) {
		if (error instanceof CliError) throw error;
		throw new CliError(
			"not_connected",
			`could not connect to the server: ${stopMessage ?? (error instanceof Error ? error.message : String(error))}`,
		);
	} finally {
		off();
	}
}

/** Announced items still missing, but nothing arrived for this long: stop waiting. */
const STALL_MS = 3_000;

export interface SettleOptions {
	/**
	 * Fallback when the server did not announce its queue: no new
	 * deliveries for this long counts as caught up.
	 */
	quietMs?: number;
	/** Upper bound for the whole wait. */
	maxMs?: number;
}

/**
 * After going online: waits until the server's queued items have arrived.
 * The welcome says how many are queued (`session.catchUp.pending`); it waits
 * until that many deliveries (stored, denied or dropped) were handled and the
 * first contact sync (it runs after every welcome) is done. Without that
 * count it falls back to a quiet period without deliveries. Ends early when
 * `signal` fires (the caller checks it).
 */
export function settle(
	cs: CliSession,
	signal?: AbortSignal,
	options: SettleOptions = {},
): Promise<void> {
	const quietMs = options.quietMs ?? 300;
	const maxMs = options.maxMs ?? 30_000;
	return new Promise((resolve) => {
		let synced = false;
		let last = Date.now();
		const started = Date.now();
		const off = cs.session.subscribe((e: SessionEvent) => {
			if (e.type === "contacts") synced = true;
			if (
				e.type === "item" ||
				e.type === "dropped" ||
				e.type === "denied" ||
				e.type === "contacts" ||
				e.type === "welcome"
			) {
				last = Date.now();
			}
		});
		const done = () => {
			clearInterval(timer);
			signal?.removeEventListener("abort", done);
			off();
			resolve();
		};
		const timer = setInterval(() => {
			const now = Date.now();
			const elapsed = now - started;
			// Without a sync event (an older server, a failed sync) stop waiting for it.
			const ready = synced || elapsed >= 1_500;
			const progress = cs.session.catchUp;
			const quiet = now - last;
			// With the announced count: until all arrived (or deliveries stalled
			// for a long time); without it: a quiet period, at most 5 s.
			const caughtUp =
				progress !== undefined
					? progress.handled >= progress.pending || quiet >= STALL_MS
					: quiet >= quietMs || elapsed >= 5_000;
			if ((ready && caughtUp) || elapsed >= maxMs) done();
		}, 50);
		if (signal?.aborted) done();
		else signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * Why prompts are refused here: inside an agent harness (see
 * `agentEnvironmentVar`) or without a terminal.
 */
export function promptRefusal(
	ctx: CliContext,
	code: string,
	what: string,
): CliError {
	const agent = agentEnvironmentVar(ctx.env);
	return new CliError(
		code,
		agent !== undefined
			? `${what} needs your confirmation, and collab does not prompt inside an agent harness (${agent} is set): run this in your own terminal`
			: `${what} needs an interactive terminal (stdin and stderr) to confirm`,
	);
}

// ---- contacts ----

/** How far the pinned keys of a contact can be trusted. */
export type ContactTrust =
	| "verified"
	| "vouched"
	| "unverified"
	| "needs_reconnecting"
	| "removed_by_peer";

/**
 * `verified`: keys pinned by the connect flow (checked with the code).
 * `vouched`: keys from the control plane, trusted because this device opted
 * in to control-plane vouches (`contacts trust-vouches on`).
 * `unverified`: keys only listed by the server; never used until connected
 * with a code. `needs_reconnecting`: the server reported other keys.
 * `removed_by_peer`: the server no longer lists a contact that was trusted
 * (the other side removed this device, or their device is gone); connect
 * again with a new code.
 */
export function contactTrust(
	contact: Contact,
	trustVouches: boolean,
): ContactTrust {
	if (contact.status === "needs_reconnecting") return "needs_reconnecting";
	if (isRemovedByPeer(contact)) return "removed_by_peer";
	if (!isTrustedContact(contact, trustVouches)) return "unverified";
	return contact.keySource === "connect" ? "verified" : "vouched";
}

/** The user's local name for a contact: its local name, else its confirmed own-device label. */
export function contactName(contact: Contact): string {
	if (contact.localName !== "") return contact.localName;
	if (contact.ownDeviceConfirmed && contact.ownDeviceLabel) {
		return contact.ownDeviceLabel;
	}
	return "";
}

/**
 * Finds a contact to talk to: trusted contacts only, by local name or
 * confirmed own-device label, then account handle (`handle` or
 * `handle@host`), then device id (client-core `find`). The display name the
 * other device chose is never matched. With `anyStatus`, an untrusted
 * contact is found too (by device id or local name), and one the server no
 * longer lists (`isRemovedByPeer`), for rename and remove.
 */
export function resolveContact(
	book: ContactBook,
	ref: string,
	options: { anyStatus?: boolean } = {},
): Contact {
	const wanted = ref.trim();
	if (wanted === "") throw new UsageError("missing contact");
	const matches = book.find(wanted);
	const [first, second] = matches;
	if (first && !second) return first;
	if (first) {
		throw new CliError(
			"contact_ambiguous",
			`more than one contact matches "${wanted}": use the device id (${matches.map((c) => c.deviceId).join(", ")})`,
		);
	}
	const key = wanted.toLowerCase();
	// Contacts not removed come first: a new device may have the name of one
	// the server no longer lists.
	const untrusted = book
		.list()
		.filter((c) => c.deviceId === wanted || c.localName.toLowerCase() === key);
	const [u, u2] = untrusted;
	if (u && !u2 && options.anyStatus) return u;
	if (u) {
		const reconnect =
			contactTrust(u, book.trustsControlPlaneVouches()) ===
			"needs_reconnecting";
		throw new CliError(
			"contact_not_trusted",
			`contact "${wanted}" is ${reconnect ? "needs reconnecting" : UNVERIFIED_HINT}: run "collab connect"`,
		);
	}
	// A contact the server no longer lists: say so instead of "no contact"
	// (rename and remove still work on it).
	const gone = book
		.list({ includeRemoved: true })
		.filter(
			(c) =>
				isRemovedByPeer(c) &&
				(c.deviceId === wanted ||
					c.localName.toLowerCase() === key ||
					(c.ownDeviceConfirmed && c.ownDeviceLabel?.toLowerCase() === key)),
		);
	const [g, g2] = gone;
	if (g && g2) {
		throw new CliError(
			"contact_ambiguous",
			`more than one contact matches "${wanted}": use the device id (${gone.map((c) => c.deviceId).join(", ")})`,
		);
	}
	if (g) {
		if (options.anyStatus) return g;
		throw new CliError("contact_removed", removedByPeerText(g));
	}
	throw new CliError(
		"contact_not_found",
		`no contact "${wanted}" (use a device id or a name from "collab contacts")`,
	);
}
