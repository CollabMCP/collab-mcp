import type { Command } from "../command.ts";
import { CLI_VERSION, runtimeInfo } from "../version.ts";

export const versionCommand: Command = {
	name: "version",
	summary: "Print the CLI version",
	run(ctx) {
		const runtime = runtimeInfo();
		const data = {
			name: "collab",
			version: CLI_VERSION,
			runtime,
			platform: ctx.platform,
			arch: process.arch,
		};
		ctx.out.result(
			data,
			() =>
				`collab ${CLI_VERSION} (${runtime.name} ${runtime.version}, ${ctx.platform}-${process.arch})`,
		);
		return 0;
	},
};
