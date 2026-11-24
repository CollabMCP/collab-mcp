/** Version of the CLI; kept equal to package.json (checked by a test). */
export const CLI_VERSION = "0.0.0";

export interface RuntimeInfo {
	name: "bun" | "node";
	version: string;
}

export function runtimeInfo(): RuntimeInfo {
	const bun = process.versions.bun;
	return typeof bun === "string"
		? { name: "bun", version: bun }
		: { name: "node", version: process.versions.node };
}
