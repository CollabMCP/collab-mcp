import { z } from "zod";
import { singleLine } from "./text.ts";

// Bounds in UTF-8 bytes. Worst case of a full TaskHints value is about 52 KiB
// of CBOR (see spec/tasks.md "Size limits").
export const MAX_PROJECT_NAME_BYTES = 256;
export const MAX_REPO_REMOTE_BYTES = 2048;
export const MAX_FILE_PATH_BYTES = 1024;
export const MAX_FILE_PATHS = 50;

/**
 * Hints filled in by the sender to help the receiving device pick an instance.
 * The repo remote is free-form (URL or scp-like `git@host:path`).
 */
export const TaskHints = z.strictObject({
	projectName: singleLine(1, MAX_PROJECT_NAME_BYTES).optional(),
	repoRemote: singleLine(1, MAX_REPO_REMOTE_BYTES).optional(),
	filePaths: z
		.array(singleLine(1, MAX_FILE_PATH_BYTES))
		.max(MAX_FILE_PATHS)
		.optional(),
});
export type TaskHints = z.infer<typeof TaskHints>;
