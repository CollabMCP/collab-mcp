// The collab plugin for OpenCode 2 (server plugin, runs inside the OpenCode
// server process). It only moves text between OpenCode and the
// `collab-opencode` binary; it never opens the collab device store.
//
// - Registers the collab MCP server (`<command> mcp`, native tools, no code
//   mode) through the MCP transform, so no config file is edited.
// - Permission evaluation: collab's sending tools always ask (OpenCode's
//   default is allow-all); reading tools and open_task (its effect is the
//   user's decision or the policy's) never ask.
// - At a prompt of a root session it runs `<command> hook user-prompt-submit`
//   and adds the summary as system text to that turn's model requests; when
//   the session is about to go idle it runs `<command> hook stop` and, once
//   per batch, continues the turn with a synthetic message (our own text).
// - While the session is idle, a long-lived `<command> watch` child reports
//   new items; the plugin wakes the session with a synthetic message.
// Subagent child sessions are left alone (one collab instance per OpenCode
// server; the hooks bind it to the root session the user last prompted).
//
// `collabPlugin` must stay self-contained (no imports, no module-level
// references): the installer writes `collabPlugin.toString()` into a plugin
// file in OpenCode's plugins folder. A test evaluates it in isolation.

export interface CollabPluginOptions {
	/** The collab-opencode command (absolute paths), e.g. ["/opt/collab/collab-opencode"]. */
	command: readonly string[];
	/** Extra environment for the MCP server, e.g. COLLAB_DATA_DIR. */
	environment?: Readonly<Record<string, string>>;
}

/** The parts of OpenCode's plugin context the plugin uses (OpenCode 2.3). */
export interface CollabPluginContext {
	readonly location: { readonly directory: string };
	readonly mcp: {
		transform(
			callback: (editor: {
				set(name: string, config: Record<string, unknown>): void;
			}) => void,
		): Promise<unknown>;
	};
	readonly permission: {
		hook(
			name: "evaluate",
			callback: (e: { action: string; effect: string }) => void,
		): Promise<unknown>;
	};
	readonly session: {
		get(input: { sessionID: string }): Promise<{ parentID?: string | null }>;
		synthetic(input: {
			sessionID: string;
			text: string;
			description?: string;
			resume?: boolean;
		}): Promise<unknown>;
		hook(
			name: "prompt" | "context" | "experimental.idle",
			callback: (input: {
				sessionID: string;
				system?: Array<{ type: "text"; text: string }>;
			}) => Promise<void> | void,
		): Promise<unknown>;
	};
}

export interface CollabPlugin {
	readonly id: string;
	setup(ctx: CollabPluginContext): Promise<() => Promise<void>>;
}

export function collabPlugin(options: CollabPluginOptions): CollabPlugin {
	return {
		id: "collab",
		async setup(ctx) {
			const { spawn } = await import("node:child_process");
			const [cmd, ...pre] = options.command;
			if (!cmd) throw new Error("collab: no command configured");
			const SERVER = "collab";
			// Tools that only read, or whose effect a dialog or the policy decides.
			const QUIET = new Set([
				"collab_inbox",
				"collab_open_task",
				"collab_account",
			]);
			const HOOK_TIMEOUT_MS = 10_000;
			const dir = ctx.location.directory;
			const parents = new Map<string, boolean>();
			/** Bounded caches: the oldest entries go first. */
			const cap = <K, V>(m: Map<K, V> | Set<K>) => {
				if (m.size <= 1000) return;
				const first = m.keys().next().value;
				if (first !== undefined) m.delete(first);
			};
			// Children get the install's environment (data dir, dialogs flag).
			const childEnv = { ...process.env, ...(options.environment ?? {}) };
			const pending = new Map<string, string>();
			const continued = new Set<string>();
			const quiet = () => {};

			await ctx.mcp.transform((editor) => {
				editor.set(SERVER, {
					type: "local",
					command: [cmd, ...pre, "mcp"],
					environment: { ...(options.environment ?? {}) },
					codemode: false,
					protocol: "legacy",
					pool: false,
				});
			});

			await ctx.permission.hook("evaluate", (e) => {
				if (!e.action.startsWith(`${SERVER}_`)) return;
				if (QUIET.has(e.action)) {
					if (e.effect === "ask") e.effect = "allow";
				} else if (e.effect === "allow") {
					e.effect = "ask";
				}
			});

			const isRoot = async (sessionID: string): Promise<boolean> => {
				const known = parents.get(sessionID);
				if (known !== undefined) return known;
				try {
					const s = await ctx.session.get({ sessionID });
					const root = !s?.parentID;
					parents.set(sessionID, root);
					cap(parents);
					return root;
				} catch {
					// Unknown: not treated as the user's session (asked again later).
					return false;
				}
			};

			/** Runs `<command> hook <event>`; the neutral JSON result or {}. */
			const runHook = (
				event: string,
				payload: Record<string, unknown>,
			): Promise<{ context?: string; continueReason?: string }> =>
				new Promise((resolve) => {
					let out = "";
					let done = false;
					const finish = (value: {
						context?: string;
						continueReason?: string;
					}) => {
						if (done) return;
						done = true;
						clearTimeout(timer);
						resolve(value);
					};
					let child: ReturnType<typeof spawn>;
					try {
						child = spawn(
							cmd,
							[...pre, "hook", event, "--adapter", "opencode"],
							{
								stdio: ["pipe", "pipe", "ignore"],
								windowsHide: true,
								env: childEnv,
							},
						);
					} catch {
						resolve({});
						return;
					}
					child.stdin?.on("error", quiet);
					const timer = setTimeout(() => {
						child.kill();
						finish({});
					}, HOOK_TIMEOUT_MS);
					child.on("error", () => finish({}));
					child.stdout?.on("data", (d: Buffer) => {
						out += String(d);
					});
					child.on("close", () => {
						try {
							const line = out.trim().split("\n").pop() ?? "";
							const v = line ? JSON.parse(line) : {};
							finish({
								...(typeof v.context === "string"
									? { context: v.context }
									: {}),
								...(typeof v.continueReason === "string"
									? { continueReason: v.continueReason }
									: {}),
							});
						} catch {
							finish({});
						}
					});
					child.stdin?.end(JSON.stringify(payload));
				});

			// The idle watcher: one child for this OpenCode server.
			let watcher: ReturnType<typeof spawn> | undefined;
			let restarts = 0;
			let closed = false;
			let state = "";
			const startWatcher = () => {
				if (closed || restarts > 3) return;
				let child: ReturnType<typeof spawn>;
				try {
					child = spawn(cmd, [...pre, "watch"], {
						stdio: ["pipe", "pipe", "ignore"],
						windowsHide: true,
						env: childEnv,
					});
				} catch {
					return;
				}
				watcher = child;
				const started = Date.now();
				child.stdin?.on("error", quiet);
				let buf = "";
				child.on("error", quiet);
				child.stdout?.on("data", (d: Buffer) => {
					buf += String(d);
					let nl = buf.indexOf("\n");
					while (nl >= 0) {
						const line = buf.slice(0, nl);
						buf = buf.slice(nl + 1);
						nl = buf.indexOf("\n");
						try {
							const v = JSON.parse(line);
							if (
								typeof v.session_id === "string" &&
								typeof v.text === "string"
							) {
								const keys = Array.isArray(v.keys) ? v.keys : [];
								ctx.session
									.synthetic({
										sessionID: v.session_id,
										text: v.text,
										description: "collab",
										resume: true,
									})
									.catch(() => {
										// Not delivered: the items are new again.
										try {
											child.stdin?.write(
												`${JSON.stringify({ release: keys })}\n`,
											);
										} catch {
											// the hooks report them at the latest after 7 days
										}
									});
							}
						} catch {
							// not ours
						}
					}
				});
				child.on("close", () => {
					if (watcher === child) watcher = undefined;
					if (closed) return;
					// A watcher that ran a while (its daily budget) restarts at once;
					// quick crashes back off and stop after a few.
					restarts = Date.now() - started > 60_000 ? 0 : restarts + 1;
					setTimeout(startWatcher, 2_000 * (restarts + 1));
				});
				if (state) child.stdin?.write(state);
			};
			const sendState = (sessionID: string, busy: boolean) => {
				state = `${JSON.stringify({ session_id: sessionID, busy, cwd: dir })}\n`;
				try {
					watcher?.stdin?.write(state);
				} catch {
					// restarted later
				}
			};
			startWatcher();

			await ctx.session.hook("prompt", async (p) => {
				if (!(await isRoot(p.sessionID))) return;
				continued.delete(p.sessionID);
				sendState(p.sessionID, true);
				const out = await runHook("user-prompt-submit", {
					session_id: p.sessionID,
					cwd: dir,
				});
				// Items told earlier in a running turn stay in its context.
				if (out.context) {
					const before = pending.get(p.sessionID);
					pending.set(
						p.sessionID,
						before ? `${before}\n${out.context}` : out.context,
					);
					cap(pending);
				}
			});

			await ctx.session.hook("context", (c) => {
				const text = pending.get(c.sessionID);
				if (text && c.system) c.system.push({ type: "text", text });
			});

			await ctx.session.hook("experimental.idle", async (i) => {
				if (!(await isRoot(i.sessionID))) return;
				const again = continued.has(i.sessionID);
				const out = await runHook("stop", {
					session_id: i.sessionID,
					cwd: dir,
					stop_hook_active: again,
				});
				if (out.continueReason && !again) {
					continued.add(i.sessionID);
					cap(continued);
					await ctx.session
						.synthetic({
							sessionID: i.sessionID,
							text: out.continueReason,
							description: "collab",
						})
						.catch(quiet);
					return;
				}
				continued.delete(i.sessionID);
				pending.delete(i.sessionID);
				sendState(i.sessionID, false);
			});

			return async () => {
				closed = true;
				watcher?.kill();
			};
		},
	};
}

export default collabPlugin;
