/**
 * Fixed system directories searched for keychain helper tools. PATH is never
 * used: entries such as `node_modules/.bin` or `~/.local/bin` are writable by
 * the user's own tools and could plant a binary that receives the key.
 */
export const TRUSTED_BIN_DIRS: readonly string[] = [
	"/usr/bin",
	"/bin",
	"/usr/local/bin",
];

/** First trusted system directory containing `name`, or undefined. */
export function findTrustedExecutable(
	name: string,
	fileExists: (path: string) => boolean,
	dirs: readonly string[] = TRUSTED_BIN_DIRS,
): string | undefined {
	for (const dir of dirs) {
		const candidate = `${dir}/${name}`;
		if (fileExists(candidate)) return candidate;
	}
	return undefined;
}
