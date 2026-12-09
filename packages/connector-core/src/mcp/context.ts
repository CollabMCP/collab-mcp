// Shared state of one MCP server process, passed to every tool.

import type {
	ConnectResult,
	ConnectWindow,
	PolicyProposalLimiter,
} from "@collabmcp/client-core";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
	ServerNotification,
	ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { ConnectorRuntime } from "../runtime/runtime.ts";
import type { ElicitationBridge } from "./elicitation.ts";

export interface OpenQuestion {
	question: string;
	answer?: string;
	/** Why the user did not let the question go out. */
	withheld?: string;
	error?: unknown;
	done: Promise<void>;
	/** True while the user's check dialog of the question is open. */
	checking: boolean;
	/** Resolves once the check is decided (at once when no check is needed). */
	checked: Promise<void>;
}

export interface ServerState {
	/** One-shot notes for the next tool result (background events). */
	notices: string[];
	connect?:
		| {
				window: ConnectWindow;
				result?: ConnectResult;
		  }
		| undefined;
	login?: { cancel(): void; startedAt: number } | undefined;
	/** Questions the agent asked senders, by task id. */
	questions: Map<string, OpenQuestion>;
	/** Policy change proposals the user did not confirm (per scope and hour). */
	policyLimiter: PolicyProposalLimiter;
	/** When the user did not confirm a pause or resume the agent proposed (ms). */
	pauseRefused: number[];
	/** When the user did not confirm a focus change the agent proposed (ms). */
	focusRefused: number[];
	/** The agent was asked once to set this session's focus. */
	focusNudged?: boolean;
	/**
	 * A tool result of this process carried untrusted data (kept in memory as
	 * well, in case recording it in the store fails).
	 */
	exposed?: boolean;
}

export interface ToolContext {
	rt: ConnectorRuntime;
	bridge: ElicitationBridge;
	state: ServerState;
	signal: AbortSignal;
	extra: RequestHandlerExtra<ServerRequest, ServerNotification>;
}

export interface ToolSpec<T extends z.ZodObject> {
	name: string;
	description: string;
	input: T;
	readOnly?: boolean;
	/**
	 * The result text is returned as is: no pending notices appended, errors
	 * as an empty result (e.g. a tool the harness calls for its hooks, which
	 * parses the text).
	 */
	raw?: boolean;
	run(args: z.infer<T>, ctx: ToolContext): Promise<string>;
}

/** Collects tool specs (keeps the input type per tool). */
export function defineTool<T extends z.ZodObject>(
	spec: ToolSpec<T>,
): ToolSpec<T> {
	return spec;
}

export function addNotice(state: ServerState, text: string): void {
	state.notices.push(text);
	if (state.notices.length > 20) state.notices.shift();
}
