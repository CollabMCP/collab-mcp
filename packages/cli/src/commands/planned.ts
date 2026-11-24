import type { Command } from "../command.ts";
import { CliError } from "../errors.ts";

/**
 * A command that is planned but whose client-core feature has not landed.
 * Registered so it shows up in help; running it fails with `not_available`
 * (exit 1). The real implementation replaces it with `registry.replace`
 * (or by editing the command's module).
 */
export function plannedCommand(name: string, summary: string): Command {
	return {
		name,
		summary,
		available: false,
		passthrough: true,
		run() {
			throw new CliError("not_available", `"${name}" is not available yet`);
		},
	};
}
