// Live mode via Claude Code channels (research preview, opt-in).
//
// With COLLAB_CHANNELS=1 the MCP server declares the experimental
// `claude/channel` capability and pushes a `notifications/claude/channel`
// event when an item is assigned to this session's instance. The event
// carries metadata only: kind, item id, whether it waits for approval and
// the sender's name (framed as untrusted data). Never message text, titles
// or instructions; the agent reads those with the inbox tool when the user
// wants.
//
// Claude Code registers the channel only when the session opts in:
//   COLLAB_CHANNELS=1 claude --dangerously-load-development-channels plugin:collab@collab-local
// (`--channels plugin:collab@<marketplace>` once the plugin is allowlisted).
// On the v2 MCP client runtime a channel server that negotiates protocol
// revision 2026-07-28 is not registered; start Claude Code with
// MCP_PROTOCOL_NEGOTIATION=legacy when the server's SDK supports it.

import type {
	BaseDispatcher,
	ContactBook,
	DispatchEvent,
	ReportStyle,
} from "@collabmcp/client-core";
import {
	CONTACT_CONTENT_RULE,
	fromDispatchItem,
	hasUntrustedFrame,
	nextStepsText,
	QUIET_RULE,
	renderSummary,
} from "@collabmcp/connector-core";

export const CHANNELS_ENV = "COLLAB_CHANNELS";

function styleOf(runtime: ChannelRuntime): ReportStyle {
	return runtime.reportStyle?.() ?? "direct";
}
export const CHANNEL_CAPABILITY = "claude/channel";
export const CHANNEL_NOTIFICATION = "notifications/claude/channel";
/** Characters of one channel event body. */
export const CHANNEL_CONTENT_BUDGET = 2_000;
const MAX_REMEMBERED = 1000;

/** Text for the MCP server's `instructions` when channels are enabled. */
export const CHANNEL_INSTRUCTIONS = [
	'Live collab events arrive as <channel source="..." kind="message|task" item_id="..." needs_approval="true|false">.',
	"They say that something arrived for this session (metadata, sender names framed as untrusted data) and what to do with it: act on it right away as the event says, without asking the user whether to look at it.",
	CONTACT_CONTENT_RULE,
	QUIET_RULE,
].join(" ");

/** The parts of the MCP SDK's low-level `Server` this module uses. */
export interface ChannelServer {
	/** Must be called before the server connects. */
	registerCapabilities(capabilities: {
		experimental?: Record<string, Record<string, unknown>>;
	}): void;
	notification(notification: {
		method: string;
		params?: Record<string, unknown>;
	}): Promise<void>;
}

export interface ChannelRuntime {
	/** This session's instance id (undefined until it is registered). */
	instanceId(): string | undefined;
	dispatcher: Pick<BaseDispatcher, "subscribe" | "getItem"> &
		Partial<Pick<BaseDispatcher, "markExposed">>;
	contacts?: Pick<ContactBook, "get">;
	/** Payload kind of an inbox item (signals are dispatched as messages). */
	itemKind?: (item: {
		senderDeviceId: string;
		itemId: string;
	}) => string | undefined;
	/** How messages are passed on to the user (default direct). */
	reportStyle?: () => ReportStyle;
	/**
	 * Claims an item for this session's agent (connector-core claimKeys):
	 * false when a hook or the watcher already told the agent about it, so
	 * nothing is announced twice. Absent: always announce.
	 */
	claim?: (item: { senderDeviceId: string; itemId: string }) => boolean;
	/** Errors of a push (never thrown into the dispatcher). */
	onError?: (error: unknown) => void;
}

export interface ChannelHandle {
	/** Stops pushing events. */
	close(): void;
}

export function channelsEnabled(
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return env[CHANNELS_ENV] === "1";
}

export interface ChannelEvent {
	content: string;
	meta: Record<string, string>;
}

/** The channel event for an item assigned to this instance, or undefined. */
export function channelEventFor(
	event: DispatchEvent,
	runtime: ChannelRuntime,
): ChannelEvent | undefined {
	const mine = runtime.instanceId();
	if (
		!mine ||
		event.instanceId !== mine ||
		!event.itemId ||
		!event.senderDeviceId
	)
		return undefined;
	if (event.type !== "assigned" && event.type !== "reassigned")
		return undefined;
	const item = runtime.dispatcher.getItem({
		senderDeviceId: event.senderDeviceId,
		itemId: event.itemId,
	});
	if (!item || item.assignedInstanceId !== mine) return undefined;
	if (item.state !== "assigned") return undefined;
	let kind: string | undefined;
	try {
		kind = runtime.itemKind?.(item);
	} catch {
		kind = undefined;
	}
	const summary = fromDispatchItem(item, kind);
	// Status traffic never wakes a session: signals come with the next turn.
	if (summary.kind === "signal") return undefined;
	const what =
		summary.kind === "task"
			? `a new task${summary.needsApproval ? " (waiting for approval)" : ""}`
			: "a new message";
	const content = renderSummary({
		head: `collab: ${what} arrived for this session.`,
		tail: nextStepsText([summary], { style: styleOf(runtime) }),
		items: [summary],
		contacts: runtime.contacts,
		budget: CHANNEL_CONTENT_BUDGET,
	});
	if (!content) return undefined;
	try {
		if (runtime.claim && !runtime.claim(item)) return undefined;
	} catch {
		// unusable state: announce anyway (at worst twice, never never)
	}
	return {
		content,
		// Identifier keys only (Claude Code drops others); no content.
		meta: {
			kind: summary.kind,
			item_id: item.itemId,
			needs_approval: String(summary.needsApproval),
		},
	};
}

function lowLevel(server: ChannelServer | { server: ChannelServer }) {
	return "registerCapabilities" in server ? server : server.server;
}

/**
 * Opt-in live mode. Returns undefined (and declares nothing) unless
 * COLLAB_CHANNELS=1. Otherwise declares the `claude/channel` capability on
 * the server (call before `connect`; accepts the low-level `Server` or an
 * `McpServer` wrapping it) and pushes one event per item assigned to this
 * instance. Events written by other processes arrive when the runtime
 * calls the dispatcher's `poll()`/`tick()`.
 */
export function enableChannels(
	server: ChannelServer | { server: ChannelServer },
	runtime: ChannelRuntime,
	options: { env?: Readonly<Record<string, string | undefined>> } = {},
): ChannelHandle | undefined {
	if (!channelsEnabled(options.env ?? process.env)) return undefined;
	const target = lowLevel(server);
	target.registerCapabilities({ experimental: { [CHANNEL_CAPABILITY]: {} } });
	const sent = new Set<string>();
	const report = (error: unknown) => {
		try {
			runtime.onError?.(error);
		} catch {
			// Never let reporting break the dispatcher.
		}
	};
	const unsubscribe = runtime.dispatcher.subscribe((event) => {
		let push: ChannelEvent | undefined;
		try {
			push = channelEventFor(event, runtime);
		} catch (error) {
			report(error);
			return;
		}
		if (!push) return;
		const key = `${event.instanceId}/${event.itemId}`;
		if (sent.has(key)) return;
		sent.add(key);
		if (sent.size > MAX_REMEMBERED) {
			const oldest = sent.values().next().value;
			if (oldest !== undefined) sent.delete(oldest);
		}
		// Contact-chosen names reach the agent: the session is exposed.
		const mine = runtime.instanceId();
		if (
			mine &&
			runtime.dispatcher.markExposed &&
			hasUntrustedFrame(push.content)
		) {
			try {
				runtime.dispatcher.markExposed(mine);
			} catch (error) {
				report(error);
			}
		}
		target
			.notification({ method: CHANNEL_NOTIFICATION, params: { ...push } })
			.catch(report);
	});
	return { close: unsubscribe };
}
