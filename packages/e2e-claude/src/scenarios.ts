// The scenarios (see README.md). Each runs against the shared harness and
// records its checks; it returns what it spent and the files it saved.

import type { Harness } from "./harness.ts";
import type { Checks } from "./report.ts";
import { HEADLESS } from "./scenarios-headless.ts";
import { INTERACTIVE } from "./scenarios-interactive.ts";

export interface ScenarioResult {
	costUsd: number;
	files: string[];
}

export interface Scenario {
	id: string;
	title: string;
	kind: "headless" | "interactive";
	run(
		h: Harness,
		checks: Checks,
		ctx: { attempt: number },
	): Promise<ScenarioResult>;
}

export const SCENARIOS: Scenario[] = [...HEADLESS, ...INTERACTIVE];
