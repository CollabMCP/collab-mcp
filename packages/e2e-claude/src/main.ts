// bun run e2e:claude [--dry] [--only H1,I2] [--model haiku|default|<name>]
//                    [--keep] [--plugin-build <dir>] [--no-retry] [--list]
//
// End-to-end scenarios of the collab plugin in real Claude Code sessions.
// Real model calls on your account: run only on request. See README.md.

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cleanupAll, installSignalHandlers } from "./cleanup.ts";
import { dryCheck } from "./dry.ts";
import { type Harness, setupHarness } from "./harness.ts";
import { hookErrors } from "./probe.ts";
import { Redactor } from "./redact.ts";
import {
	type Attempt,
	CheckFailed,
	Checks,
	formatSummary,
	type ScenarioOutcome,
	verdict,
} from "./report.ts";
import { SCENARIOS, type Scenario } from "./scenarios.ts";

const USAGE = `usage: bun run e2e:claude [options]

  --dry                setup, model-free checks and teardown only
  --only <ids>         scenarios to run, comma separated (see --list)
  --model <m>          haiku (default), default (the account's default model) or a model name
  --keep               keep the work dir (config dirs, data dirs, server database)
  --plugin-build <dir> reuse a plugin build instead of building one
  --no-retry           do not retry a failed scenario
  --no-scrub           do not set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
  --list               list the scenarios
  -h, --help           this text

Environment: COLLAB_E2E_MODEL (like --model), COLLAB_TEST_TIMEOUT_SCALE,
CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY (else your Claude Code login is reused),
COLLAB_E2E_CLAUDE_BIN (claude binary), COLLAB_E2E_SERVER_DIR (server repository
checkout; default: the parent directory when this repository is its submodule).`;

function log(line: string): void {
	process.stderr.write(`e2e-claude: ${line}\n`);
}

function modelOf(value: string | undefined): string | undefined {
	const m = value ?? process.env.COLLAB_E2E_MODEL ?? "haiku";
	return m === "default" ? undefined : m;
}

async function runScenario(
	h: Harness,
	s: Scenario,
	retry: boolean,
): Promise<ScenarioOutcome> {
	const outcome: ScenarioOutcome = { id: s.id, title: s.title, attempts: [] };
	const max = retry ? 2 : 1;
	for (let n = 1; n <= max; n++) {
		log(`${s.id}: ${s.title}${n > 1 ? " (retry)" : ""}`);
		const checks = new Checks();
		const started = Date.now();
		const attempt: Attempt = {
			ok: false,
			checks: checks.list,
			costUsd: 0,
			durationMs: 0,
			files: [],
		};
		const logsBefore = {
			alice: hookErrors(h.alice.dataDir).length,
			bob: hookErrors(h.bob.dataDir).length,
		};
		try {
			const r = await s.run(h, checks, { attempt: n });
			attempt.costUsd = r.costUsd;
			attempt.files = r.files;
			// Hooks never fail towards Claude Code; they log codes instead.
			for (const d of ["alice", "bob"] as const) {
				const added = hookErrors(h[d].dataDir).slice(logsBefore[d]);
				if (added.trim())
					h.save(`${s.id}-attempt${n}-${d}-hook-errors.log`, added);
				// Expected lines: a rebound instance, and in headless scenarios
				// (COLLAB_WATCH=0) the watcher's own note that it is off. In
				// interactive ones the watcher must run, so that note is an error.
				const bad = added.split("\n").filter(
					(l) =>
						l.trim() &&
						!/instance_rebound/.test(l) &&
						!(s.kind === "headless" && /\bwatch disabled session=/.test(l)) &&
						// Claude Code stops the watcher when the scenario closes
						// the session: an expected end, not an error.
						!/\bwatch aborted session=/.test(l),
				);
				checks.check(
					`no hook errors logged on ${d}`,
					bad.length === 0,
					bad.slice(0, 3).join(" | "),
				);
			}
			attempt.ok = checks.ok && checks.list.length > 0;
			if (checks.list.length === 0)
				attempt.error = "the scenario made no checks";
		} catch (error) {
			attempt.ok = false;
			attempt.error =
				error instanceof CheckFailed
					? `stopped at a failed check: ${error.message}`
					: h.redactor.redact(
							error instanceof Error
								? `${error.name}: ${error.message}`
								: String(error),
						);
			const partial = (error as { costUsd?: unknown }).costUsd;
			if (typeof partial === "number") attempt.costUsd = partial;
		}
		attempt.durationMs = Date.now() - started;
		outcome.attempts.push(attempt);
		log(`${s.id}: ${attempt.ok ? "ok" : "failed"}`);
		if (attempt.ok) break;
	}
	return outcome;
}

async function main(): Promise<number> {
	const { values } = parseArgs({
		options: {
			dry: { type: "boolean", default: false },
			only: { type: "string" },
			model: { type: "string" },
			keep: { type: "boolean", default: false },
			"plugin-build": { type: "string" },
			"no-retry": { type: "boolean", default: false },
			"no-scrub": { type: "boolean", default: false },
			list: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	if (values.help) {
		console.log(USAGE);
		return 0;
	}
	if (values.list) {
		for (const s of SCENARIOS)
			console.log(`${s.id}  ${s.kind.padEnd(11)} ${s.title}`);
		return 0;
	}
	let selected = SCENARIOS;
	if (values.only) {
		const ids = values.only.split(",").map((s) => s.trim().toUpperCase());
		const unknown = ids.filter((id) => !SCENARIOS.some((s) => s.id === id));
		if (unknown.length > 0) {
			console.error(`unknown scenario(s): ${unknown.join(", ")}`);
			return 2;
		}
		selected = SCENARIOS.filter((s) => ids.includes(s.id));
	}
	if (selected.length === 0 && !values.dry) {
		console.error("no scenario selected");
		return 2;
	}
	const model = modelOf(values.model);
	installSignalHandlers();

	let h: Harness | undefined;
	let outDir: string | undefined;
	const redactor = new Redactor();
	const outcomes: ScenarioOutcome[] = [];
	try {
		h = await setupHarness({
			model,
			keep: values.keep,
			scrub: !values["no-scrub"],
			log,
			redactor,
			onOutDir: (dir) => {
				outDir = dir;
			},
			...(values["plugin-build"]
				? { pluginBuild: values["plugin-build"] }
				: {}),
		});
		const setup = new Checks();
		const started = Date.now();
		dryCheck(h, setup);
		outcomes.push({
			id: "SETUP",
			title:
				"setup without a model call (plugin install, allow rules, logins, contacts)",
			attempts: [
				{
					ok: setup.ok,
					checks: setup.list,
					costUsd: 0,
					durationMs: Date.now() - started,
					files: [],
				},
			],
		});
		if (setup.ok && !values.dry) {
			for (const s of selected) {
				outcomes.push(await runScenario(h, s, !values["no-retry"]));
			}
		}
	} catch (error) {
		const text =
			error instanceof Error
				? `${error.name}: ${error.message}`
				: String(error);
		log(`setup failed: ${redactor.redact(text)}`);
		outcomes.push({
			id: "SETUP",
			title: "setup",
			attempts: [
				{
					ok: false,
					checks: [],
					error: redactor.redact(text),
					costUsd: 0,
					durationMs: 0,
					files: [],
				},
			],
		});
	}
	const failures = await cleanupAll();
	for (const f of failures) log(`cleanup: ${f}`);
	// Self-check: no registered secret in anything saved (names only).
	const savedDir = outDir ? join(outDir, "transcripts") : undefined;
	if (savedDir && existsSync(savedDir)) {
		for (const f of readdirSync(savedDir)) {
			const text = readFileSync(join(savedDir, f), "utf8");
			if (redactor.leaks(text)) {
				rmSync(join(savedDir, f), { force: true });
				failures.push(`a secret was found in ${f}; the file was deleted`);
				log(`a secret was found in ${f}; the file was deleted`);
			}
		}
	}
	const total = outcomes.reduce(
		(s, o) => s + o.attempts.reduce((t, a) => t + a.costUsd, 0),
		0,
	);
	if (h) {
		const summary = formatSummary(outcomes, {
			outDir: h.outDir,
			model: model ?? "account default",
			totalCostUsd: total,
		}).concat(
			failures.length > 0
				? `\nFAILED outside the scenarios:\n${failures.map((f) => `  ${f}`).join("\n")}`
				: "",
		);
		h.save("summary.txt", summary);
		h.save("summary.json", JSON.stringify(outcomes, null, 2));
		console.log(h.redactor.redact(summary));
	} else if (outDir) {
		log(`output (logs saved before the failure): ${outDir}`);
	}
	return outcomes.every((o) => verdict(o) !== "FAIL") && failures.length === 0
		? 0
		: 1;
}

process.exit(await main());
