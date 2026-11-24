// The dry check: everything the setup promises, verified without a model
// call. Uses the installed plugin binary's CLI (same store as the plugin) in
// each device's environment, without the credential.

import { spawnSync } from "node:child_process";
import { ALLOW_RULES, type ClaudeDevice, checkInstall } from "./claude.ts";
import { type Harness, pluginBinary } from "./harness.ts";
import type { Checks } from "./report.ts";

function cli(
	h: Harness,
	device: ClaudeDevice,
	args: string[],
	offline = true,
): { status: number; json: unknown; text: string } {
	const env = device.env();
	delete env.CLAUDE_CODE_OAUTH_TOKEN;
	delete env.ANTHROPIC_API_KEY;
	const r = spawnSync(
		pluginBinary(device),
		[...args, "--json", ...(offline ? ["--offline"] : [])],
		{
			env,
			cwd: device.projectDir,
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	const text = h.redactor.redact(`${r.stdout ?? ""}${r.stderr ?? ""}`);
	let json: unknown;
	try {
		json = JSON.parse(r.stdout ?? "");
	} catch {
		json = undefined;
	}
	return { status: r.status ?? -1, json, text };
}

export function dryCheck(h: Harness, checks: Checks): void {
	for (const device of [h.alice, h.bob]) {
		const install = checkInstall(device);
		checks.check(
			`${device.name}: plugin installed and enabled from the local marketplace`,
			install.pluginInstalled && install.pluginEnabled,
		);
		checks.check(
			`${device.name}: allow-tools added exactly the read-only tools`,
			ALLOW_RULES.every((r) => install.allowRules.includes(r)) &&
				install.allowRules.length === ALLOW_RULES.length,
			install.allowRules.join(", "),
		);
		checks.check(
			`${device.name}: no credential file in the config dir`,
			install.credentialFiles.length === 0,
		);
		const status = cli(h, device, ["status"], false);
		h.save(`dry-${device.name}-status.json`, status.text);
		const s = JSON.stringify(status.json ?? {});
		checks.check(
			`${device.name}: logged in (plugin binary status)`,
			status.status === 0 && /"loggedIn":\s*true/.test(s),
			status.status === 0 ? "" : status.text.slice(0, 300),
		);
		const contacts = cli(h, device, ["contacts"]);
		h.save(`dry-${device.name}-contacts.json`, contacts.text);
		const others = (["alice", "bob", "carol"] as const).filter(
			(n) => n !== device.name,
		);
		const list = ((contacts.json as { contacts?: unknown } | undefined)
			?.contacts ?? []) as {
			deviceId?: string;
			localName?: string;
			trust?: string;
			status?: string;
		}[];
		const seen = list.map((c) => `${c.localName}=${c.trust}/${c.status}`);
		checks.check(
			`${device.name}: contacts ${others.join(", ")} verified and active`,
			contacts.status === 0 &&
				list.length === others.length &&
				others.every((n) =>
					list.some(
						(c) =>
							c.localName === n &&
							c.deviceId === h.ids[n] &&
							c.trust === "verified" &&
							c.status === "active",
					),
				),
			contacts.status === 0 ? seen.join(", ") : contacts.text.slice(0, 300),
		);
	}
}
