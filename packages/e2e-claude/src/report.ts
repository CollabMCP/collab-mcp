// Checks and the run summary. A scenario records named checks with their
// evidence; it passes when every check passed and nothing threw.

export interface Check {
	name: string;
	ok: boolean;
	/** What was seen (short, redacted by the caller before saving). */
	evidence: string;
	/** Lenient keyword checks on free text are marked as such. */
	lenient?: boolean;
}

export class Checks {
	readonly list: Check[] = [];

	check(name: string, ok: boolean, evidence = "", lenient = false): boolean {
		this.list.push({ name, ok, evidence, ...(lenient ? { lenient } : {}) });
		return ok;
	}

	/** A check that must pass for the scenario to go on. */
	require(name: string, ok: boolean, evidence = ""): void {
		if (!this.check(name, ok, evidence)) {
			throw new CheckFailed(name, evidence);
		}
	}

	get ok(): boolean {
		return this.list.every((c) => c.ok);
	}
}

export class CheckFailed extends Error {
	override name = "CheckFailed";
	constructor(check: string, evidence: string) {
		super(`${check}${evidence ? `: ${evidence}` : ""}`);
	}
}

export interface Attempt {
	ok: boolean;
	checks: Check[];
	error?: string;
	costUsd: number;
	durationMs: number;
	/** Transcript files of this attempt. */
	files: string[];
}

export interface ScenarioOutcome {
	id: string;
	title: string;
	attempts: Attempt[];
}

export function verdict(
	o: ScenarioOutcome,
): "PASS" | "PASS (on retry)" | "FAIL" {
	const last = o.attempts.at(-1);
	if (!last?.ok) return "FAIL";
	return o.attempts.length > 1 ? "PASS (on retry)" : "PASS";
}

function oneLine(s: string, max = 160): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

export function formatSummary(
	outcomes: readonly ScenarioOutcome[],
	extra: { outDir: string; model: string; totalCostUsd: number },
): string {
	const lines: string[] = [];
	lines.push("");
	lines.push(`collab e2e in real Claude Code (model: ${extra.model})`);
	lines.push("");
	for (const o of outcomes) {
		lines.push(`${verdict(o).padEnd(15)} ${o.id}  ${o.title}`);
		o.attempts.forEach((a, i) => {
			const label = o.attempts.length > 1 ? `  attempt ${i + 1}: ` : "  ";
			lines.push(
				`${label}${a.ok ? "ok" : "failed"} in ${(a.durationMs / 1000).toFixed(0)} s, $${a.costUsd.toFixed(4)}`,
			);
			for (const c of a.checks) {
				const mark = c.ok ? "ok  " : "FAIL";
				const lenient = c.lenient ? " (lenient)" : "";
				lines.push(
					`    [${mark}] ${c.name}${lenient}${c.evidence ? `: ${oneLine(c.evidence)}` : ""}`,
				);
			}
			if (a.error) lines.push(`    error: ${oneLine(a.error, 400)}`);
		});
	}
	const passed = outcomes.filter((o) => verdict(o) !== "FAIL").length;
	lines.push("");
	lines.push(
		`${passed}/${outcomes.length} scenarios passed; cost $${extra.totalCostUsd.toFixed(4)} (measured: stream-json results and the status line cost)`,
	);
	lines.push(`transcripts: ${extra.outDir}/transcripts`);
	return lines.join("\n");
}
