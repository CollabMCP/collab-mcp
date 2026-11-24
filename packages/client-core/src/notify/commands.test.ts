import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
	buildLinuxCommand,
	buildMacCommand,
	buildToastScript,
	buildWindowsToastCommand,
	escapeNotifyMarkup,
	OSASCRIPT_ARGV_SENTINEL,
	OSASCRIPT_LINES,
	OSASCRIPT_PATH,
	POWERSHELL_APP_ID,
	POWERSHELL_ARGS,
	TOAST_SHOW_STATEMENT,
} from "./commands.ts";
import {
	APP_NAME,
	type ComposedNotification,
	composeNotification,
} from "./compose.ts";
import type { NotifyInput } from "./types.ts";

const ch = (...codes: number[]) => String.fromCodePoint(...codes);

// Payloads aimed at shells, AppleScript, PowerShell, XML and argv parsing.
const PAYLOADS: string[] = [
	`"; do shell script "touch /tmp/pwned" --`,
	`" & (do shell script "id") & "`,
	`end run\non run\ndo shell script "id"`,
	"'; Start-Process calc; '",
	"''; Start-Process calc; ''",
	"$(Start-Process calc)",
	"`$(calc)` `n `r",
	`$env:USERPROFILE $\{env:PATH} @(1) @'\nx\n'@`,
	`${ch(0x2018)}; calc; ${ch(0x2019)} ${ch(0x201c)}x${ch(0x201d)}`,
	"$(touch /tmp/pwned) `id` ; | && > /tmp/x",
	"-e display dialog 1",
	"--help",
	`</text><actions><action content="x" arguments="cmd"/></actions><text>`,
	`<b>bold</b> <a href="file:///etc/passwd">x</a> <img src="x"/> &amp;`,
	`line1\nline2\r\nline3${ch(0)}${ch(0x1b)}]0;title${ch(7)}`,
	`#{system('id')} %0a %00 \\" \\'`,
];

function compose(
	senderName: string,
	kind: NotifyInput["kind"] = "task",
	id = "msg-1",
): ComposedNotification {
	const n = composeNotification({ id, senderName, kind });
	if (!n) throw new Error("compose failed");
	return n;
}

/** Replace every base64 string literal with a placeholder. */
function skeleton(script: string): string {
	return script.replace(/D '[A-Za-z0-9+/]*={0,2}'/g, "D '<b64>'");
}

function base64Literals(script: string): string[] {
	return [...script.matchAll(/D '([A-Za-z0-9+/]*={0,2})'/g)].map((m) =>
		Buffer.from(m[1] ?? "", "base64").toString("utf8"),
	);
}

describe("macOS command", () => {
	test("script is constant and text is passed as argv after --", () => {
		const spec = buildMacCommand(compose("Ada"));
		expect(spec.file).toBe(OSASCRIPT_PATH);
		expect(spec.args).toEqual([
			"-e",
			OSASCRIPT_LINES[0],
			"-e",
			OSASCRIPT_LINES[1],
			"-e",
			OSASCRIPT_LINES[2],
			"--",
			OSASCRIPT_ARGV_SENTINEL,
			APP_NAME,
			"New task from Ada",
		]);
	});

	test("payloads cannot alter the script or options", () => {
		const reference = buildMacCommand(compose("a")).args.slice(0, 9);
		for (const p of PAYLOADS) {
			const n = compose(p);
			const spec = buildMacCommand(n);
			expect(spec.args.length).toBe(10);
			// Script, "--" and the sentinel never change; the title is fixed.
			expect(spec.args.slice(0, 9)).toEqual(reference);
			expect(spec.args[8]).toBe(APP_NAME);
			expect(spec.args[9]).toBe(n.body);
			expect(spec.args[9]).toStartWith("New task from ");
			expect(spec.args[9]).not.toMatch(/[\n\r]/);
			expect(spec.env).toBeUndefined();
		}
	});
});

describe("Linux command", () => {
	test("uses -- before positional text", () => {
		const spec = buildLinuxCommand(compose("--help"), "/usr/bin/notify-send");
		expect(spec.file).toBe("/usr/bin/notify-send");
		const dd = spec.args.indexOf("--");
		expect(dd).toBe(spec.args.length - 3);
		expect(spec.args.slice(dd + 1)).toEqual([APP_NAME, "New task from --help"]);
	});

	test("escapes markup in title and body", () => {
		expect(escapeNotifyMarkup(`<a href="x">'&'</a>`)).toBe(
			"&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
		);
		for (const p of PAYLOADS) {
			const spec = buildLinuxCommand(compose(p));
			expect(spec.args.length).toBe(5);
			for (const text of spec.args.slice(3)) {
				expect(text).not.toMatch(/[<>"']/);
			}
		}
	});
});

describe("Windows toast command", () => {
	const n = compose("Ada", "task", "msg-1");

	test("sends the script on stdin with a fixed argument layout", () => {
		const spec = buildWindowsToastCommand(n, "C:\\ps.exe", "/mnt/c/");
		expect(spec.file).toBe("C:\\ps.exe");
		expect(spec.cwd).toBe("/mnt/c/");
		expect(spec.args).toEqual([
			"-NoProfile",
			"-NoLogo",
			"-NonInteractive",
			"-Command",
			"-",
		]);
		expect(spec.args).toEqual([...POWERSHELL_ARGS]);
		expect(spec.args.join(" ")).not.toMatch(/Bypass|Encoded|ExecutionPolicy/i);
		expect(spec.stdin).toBe(buildToastScript(n));
		expect(base64Literals(spec.stdin ?? "")).toEqual([
			APP_NAME,
			"New task from Ada",
			"msg-1",
			POWERSHELL_APP_ID,
		]);
	});

	test("script is quiet, avoids module autoloading and is plain ASCII", () => {
		const script = buildToastScript(compose(`Zo${ch(0xeb)} ${ch(0x1f600)}`));
		expect(script).toStartWith(
			"try { $ProgressPreference = 'SilentlyContinue'; $PSModuleAutoLoadingPreference = 'None'; ",
		);
		expect(script).not.toMatch(/New-Object|Out-Null|Write-Output/);
		expect(script).toContain("CreateTextNode($title)");
		expect(script).toContain(TOAST_SHOW_STATEMENT);
		// One statement line plus the exit line: "-Command -" reads line by line.
		expect(script.trimEnd().split("\n").length).toBe(2);
		expect(script).toMatch(/^[\x20-\x7e\n]*$/);
	});

	test("no cwd when none is given", () => {
		expect(buildWindowsToastCommand(n, "C:\\ps.exe").cwd).toBeUndefined();
	});

	test("payloads only change base64 literals", () => {
		const reference = skeleton(buildToastScript(n));
		for (const p of PAYLOADS) {
			const composed = compose(p, "message", p);
			const script = buildToastScript(composed);
			expect(skeleton(script)).toBe(reference);
			const [title, body, tag] = base64Literals(script);
			expect(title).toBe(APP_NAME);
			expect(body).toBe(composed.body);
			expect(tag).toMatch(/^[A-Za-z0-9._:-]{0,64}$/);
			// The raw payload text never appears in the script source.
			if (p.length > 3) expect(script).not.toContain(p);
		}
	});

	test("non-ASCII text round-trips through the literals", () => {
		const name = `Zo${ch(0xeb)} ${ch(0x1f600)} ${ch(0x65e5)}${ch(0x672c)}`;
		const script = buildToastScript(compose(name));
		expect(base64Literals(script)[1]).toBe(`New task from ${name}`);
	});
});

// Opt-in: runs the generated script through the real Windows PowerShell, with the
// final Show statement replaced by printing the toast XML (base64 of UTF-8, so the
// console code page does not matter). Run with COLLAB_NOTIFY_REAL=1 on Windows or
// WSL with interop.
const REAL_POWERSHELL = [
	"/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
	"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
].find((p) => existsSync(p));
const runReal =
	process.env.COLLAB_NOTIFY_REAL === "1" && REAL_POWERSHELL !== undefined;

describe.skipIf(!runReal)("real PowerShell (COLLAB_NOTIFY_REAL=1)", () => {
	const printXml =
		"[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($xml.GetXml())))";

	function run(script: string) {
		const result = spawnSync(REAL_POWERSHELL ?? "", [...POWERSHELL_ARGS], {
			input: script,
			encoding: "utf8",
			timeout: 30_000,
			...(REAL_POWERSHELL?.startsWith("/mnt/c/") ? { cwd: "/mnt/c/" } : {}),
		});
		return result;
	}

	test("payloads stay text inside the toast XML", () => {
		const names = [
			...PAYLOADS,
			`Zo${ch(0xeb)} ${ch(0x1f600)} ${ch(0x65e5)}${ch(0x672c)}`,
		];
		for (const name of names) {
			const n = compose(name, "question", name);
			const result = run(buildToastScript(n, printXml));
			expect(result.stderr).toBe("");
			expect(result.status).toBe(0);
			const xml = Buffer.from(result.stdout, "base64").toString("utf8");
			const texts = [...xml.matchAll(/<text>([^<]*)<\/text>/g)].map(
				(m) => m[1],
			);
			expect(texts.length).toBe(2);
			expect(xml).not.toContain("<action");
			expect(xml).not.toContain("<b>");
			const unescapeXml = (s: string) =>
				s
					.replace(/&lt;/g, "<")
					.replace(/&gt;/g, ">")
					.replace(/&quot;/g, '"')
					.replace(/&apos;/g, "'")
					.replace(/&amp;/g, "&");
			expect(unescapeXml(texts[0] ?? "")).toBe(APP_NAME);
			expect(unescapeXml(texts[1] ?? "")).toBe(n.body);
		}
	}, 120_000);

	test("errors give a non-zero exit code and a readable message", () => {
		const result = run(buildToastScript(compose("Ada"), "throw 'boom'"));
		expect(result.status).toBe(1);
		expect(result.stderr.trim()).toBe("boom");
	}, 30_000);
});
