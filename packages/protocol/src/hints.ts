import { z } from "zod";
import { singleLine } from "./text.ts";

// Bounds in UTF-8 bytes. Worst case of a full TaskHints value is about 52 KiB
// of CBOR (see spec/tasks.md "Size limits").
export const MAX_PROJECT_NAME_BYTES = 256;
export const MAX_REPO_REMOTE_BYTES = 2048;
export const MAX_FILE_PATH_BYTES = 1024;
export const MAX_FILE_PATHS = 50;
export const MAX_TOPIC_BYTES = 200;

/**
 * Hints filled in by the sender to help the receiving device pick an instance.
 * The repo remote is free-form (URL or scp-like `git@host:path`). The topic is
 * the thread's subject in a few words (spec/topics.md).
 */
export const TaskHints = z.strictObject({
	projectName: singleLine(1, MAX_PROJECT_NAME_BYTES).optional(),
	repoRemote: singleLine(1, MAX_REPO_REMOTE_BYTES).optional(),
	filePaths: z
		.array(singleLine(1, MAX_FILE_PATH_BYTES))
		.max(MAX_FILE_PATHS)
		.optional(),
	topic: singleLine(1, MAX_TOPIC_BYTES).optional(),
});
export type TaskHints = z.infer<typeof TaskHints>;

/**
 * True when two optional hint values are equal field by field (key order and
 * an absent versus empty file list do not matter).
 */
export function sameTaskHints(a?: TaskHints, b?: TaskHints): boolean {
	const files = (h?: TaskHints) => h?.filePaths ?? [];
	const fa = files(a);
	const fb = files(b);
	return (
		a?.projectName === b?.projectName &&
		a?.repoRemote === b?.repoRemote &&
		a?.topic === b?.topic &&
		fa.length === fb.length &&
		fa.every((p, i) => p === fb[i])
	);
}
