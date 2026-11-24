// Workspace of a harness session: folders from the MCP roots (fallback
// the project dir the harness gives) and their git remotes.

import { execFile } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Workspace } from "@collab-mcp/client-core";

/** At most this many folders are registered (roots beyond it are ignored). */
export const MAX_WORKSPACE_FOLDERS = 16;
export const GIT_TIMEOUT_MS = 2000;

/** Folder paths of `file://` root URIs; other schemes and bad URIs are skipped. */
export function foldersFromRoots(
	roots: ReadonlyArray<{ uri: string }>,
): string[] {
	const out: string[] = [];
	for (const root of roots) {
		if (typeof root?.uri !== "string" || !root.uri.startsWith("file:")) {
			continue;
		}
		try {
			const path = fileURLToPath(root.uri);
			if (isAbsolute(path)) out.push(resolve(path));
		} catch {
			// not a local file URI
		}
	}
	return dedupe(out).slice(0, MAX_WORKSPACE_FOLDERS);
}

function dedupe(values: readonly string[]): string[] {
	return [...new Set(values)];
}

export type GitRemoteReader = (folder: string) => Promise<string | undefined>;

/**
 * `git config --get remote.origin.url` in the folder (execFile, no shell,
 * with a timeout). Undefined when git is missing, the folder is no repo,
 * there is no origin, or anything goes wrong.
 */
export const readGitRemote: GitRemoteReader = (folder) =>
	new Promise((done) => {
		try {
			execFile(
				"git",
				["config", "--get", "remote.origin.url"],
				{
					cwd: folder,
					timeout: GIT_TIMEOUT_MS,
					windowsHide: true,
					maxBuffer: 16 * 1024,
					env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
				},
				(error, stdout) => {
					if (error) return done(undefined);
					const url = String(stdout).trim();
					done(url.length > 0 && url.length <= 2048 ? url : undefined);
				},
			);
		} catch {
			done(undefined);
		}
	});

/** Folders (roots first, then the project dir) and their git remotes. */
export async function resolveWorkspace(input: {
	roots?: ReadonlyArray<{ uri: string }> | undefined;
	projectDir?: string | undefined;
	cwd?: string | undefined;
	gitRemote?: GitRemoteReader;
}): Promise<Workspace> {
	let folders = input.roots ? foldersFromRoots(input.roots) : [];
	if (folders.length === 0) {
		const fallback = input.projectDir ?? input.cwd;
		if (fallback && isAbsolute(fallback)) folders = [resolve(fallback)];
	}
	const reader = input.gitRemote ?? readGitRemote;
	const remotes = await Promise.all(folders.map((f) => reader(f)));
	return {
		folders,
		gitRemotes: dedupe(remotes.filter((r): r is string => r !== undefined)),
	};
}
