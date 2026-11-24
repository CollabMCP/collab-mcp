// Test harness: a collab MCP server with an in-memory MCP client playing a
// harness (capabilities, roots, elicitation answers, per-call _meta).
// Test-only. Connector packages wrap it with their profile and environment.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
	type ElicitRequest,
	ElicitRequestSchema,
	type ElicitResult,
	ListRootsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { type Env, type HarnessProfile, readCollabEnv } from "../harness.ts";
import { type FormRequest, formLabels } from "../mcp/elicitation.ts";
import {
	type CollabMcpServer,
	createCollabMcpServer,
	type McpServerOptions,
} from "../mcp/server.ts";
import type { ConnectorRuntime } from "../runtime/runtime.ts";

export type ElicitHandler = (
	params: ElicitRequest["params"],
) => ElicitResult | Promise<ElicitResult>;

/** A profile for tests: session id and project dir from TEST_* variables. */
export const TEST_PROFILE: HarnessProfile = {
	id: "test-harness",
	texts: {
		name: "Test Harness",
		headlessReason: "headless test run, or COLLAB_INTERACTIVE=0",
		fastAcceptAdvice: "Remove whatever answers collab dialogs automatically.",
	},
	harnessPid: () => process.ppid,
	readEnv: (env: Env) =>
		readCollabEnv(env, {
			sessionId: env.TEST_SESSION_ID,
			projectDir: env.TEST_PROJECT_DIR,
			headless: env.TEST_HEADLESS === "1",
		}),
};

export interface HarnessOptions {
	/** Declare elicitation (default true); "bare" declares `elicitation: {}`. */
	elicitation?: boolean | "bare" | { form?: boolean; url?: boolean };
	/** Root folders reported by the client (default: the project dir). */
	roots?: string[] | null;
	/** Variables on top of the base set (data dir, file keystore, no notifications). */
	env?: Record<string, string>;
	/** Harness variables for the project dir, e.g. { X_PROJECT_DIR: dir }. */
	envFor?: (paths: { projectDir: string }) => Record<string, string>;
	dataDir?: string;
	elicit?: ElicitHandler;
	/** Default TEST_PROFILE (session "session-1" via TEST_SESSION_ID). */
	profile?: HarnessProfile;
	server?: Partial<McpServerOptions>;
	/** Builds the server (default the shared createCollabMcpServer). */
	createServer?: (options: McpServerOptions) => CollabMcpServer;
	/** Client name in the MCP handshake. */
	clientName?: string;
	/** `_meta` sent with every tool call (harnesses that pass the session there). */
	meta?: Record<string, unknown>;
}

export interface Harness {
	server: CollabMcpServer;
	client: Client;
	dataDir: string;
	projectDir: string;
	env: Record<string, string>;
	elicitations: ElicitRequest["params"][];
	/** Replaces the elicitation answers. */
	onElicit(handler: ElicitHandler): void;
	rt(): Promise<ConnectorRuntime>;
	call(
		name: string,
		args: Record<string, unknown>,
		meta?: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean }>;
	close(): Promise<void>;
}

export function tempRoot(prefix = "collab-"): {
	dir: string;
	done(): void;
} {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function startHarness(
	root: string,
	options: HarnessOptions = {},
): Promise<Harness> {
	const dataDir = options.dataDir ?? join(root, "data");
	const projectDir = join(root, "project-alpha");
	const profile = options.profile ?? TEST_PROFILE;
	const env: Record<string, string> = {
		COLLAB_DATA_DIR: dataDir,
		COLLAB_KEYSTORE: "file",
		COLLAB_DESKTOP_NOTIFY: "0",
		PATH: process.env.PATH ?? "",
		...(options.envFor
			? options.envFor({ projectDir })
			: profile === TEST_PROFILE
				? { TEST_SESSION_ID: "session-1", TEST_PROJECT_DIR: projectDir }
				: {}),
		...options.env,
	};
	const server = (options.createServer ?? createCollabMcpServer)({
		profile,
		env,
		gitRemote: async () => "git@example.com:team/alpha.git",
		runtime: { notifier: null, heartbeatMs: 60_000 },
		log: () => {},
		...options.server,
	});
	const e = options.elicitation ?? true;
	const elicitation =
		e === false
			? undefined
			: e === "bare"
				? {}
				: e === true
					? { form: {}, url: {} }
					: {
							...(e.form !== false ? { form: {} } : {}),
							...(e.url ? { url: {} } : {}),
						};
	const roots = options.roots === undefined ? [projectDir] : options.roots;
	const client = new Client(
		{ name: options.clientName ?? "test-client", version: "test" },
		{
			capabilities: {
				...(elicitation ? { elicitation } : {}),
				...(roots ? { roots: { listChanged: true } } : {}),
			},
		},
	);
	const elicitations: ElicitRequest["params"][] = [];
	const quoted: string[] = [];
	const unchecked: string[] = [];
	let handler: ElicitHandler =
		options.elicit ?? (() => ({ action: "cancel" }) as ElicitResult);
	if (elicitation) {
		client.setRequestHandler(ElicitRequestSchema, async (req) => {
			elicitations.push(req.params);
			if (req.params.mode !== "url") {
				const form = req.params as FormRequest;
				// Some clients show a title or label with a double quote as an
				// escaped JSON string: no dialog may use one.
				for (const label of formLabels(form)) {
					if (label.includes('"')) quoted.push(label);
				}
				// Some clients accept a form without fields on their own (full
				// access modes): every collab dialog must ask for an answer.
				const props = Object.keys(form.requestedSchema?.properties ?? {});
				const required = form.requestedSchema?.required ?? [];
				if (props.length === 0 || required.length === 0) {
					unchecked.push(form.message.split("\n")[0] ?? "");
				}
			}
			return handler(req.params);
		});
	}
	if (roots) {
		client.setRequestHandler(ListRootsRequestSchema, async () => ({
			roots: roots.map((r) => ({ uri: `file://${r}` })),
		}));
	}
	const [a, b] = InMemoryTransport.createLinkedPair();
	await server.connect(b);
	await client.connect(a);
	return {
		server,
		client,
		dataDir,
		projectDir,
		env,
		elicitations,
		onElicit(h) {
			handler = h;
		},
		rt: () => server.ready(),
		async call(name, args, meta) {
			const m = meta ?? options.meta;
			const r = (await client.callTool({
				name,
				arguments: args,
				...(m ? { _meta: m } : {}),
			})) as {
				content: Array<{ type: string; text?: string }>;
				isError?: boolean;
			};
			return {
				text: r.content.map((c) => c.text ?? "").join("\n"),
				isError: r.isError === true,
			};
		},
		async close() {
			await client.close().catch(() => {});
			await server.close();
			const problems = [
				...quoted.map((l) => `dialog label with a double quote: ${l}`),
				...unchecked.map((l) => `dialog without a required field: ${l}`),
			];
			if (problems.length > 0) throw new Error(problems.join(" | "));
		},
	};
}
