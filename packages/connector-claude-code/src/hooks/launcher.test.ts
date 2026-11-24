import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	refreshStatuslineLauncher,
	statuslineLauncherPath,
	WINDOWS_LAUNCHER_NAME,
} from "./launcher.ts";

let dir: string;
let env: Record<string, string>;
const binary = (root: string, exe = "") =>
	join(dir, root, "runtime", `collab-claude${exe}`);

function plugin(version: string, exe = ""): string {
	const root = join(dir, version);
	mkdirSync(join(root, "runtime"), { recursive: true });
	writeFileSync(binary(version, exe), "bin");
	return root;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-cc-launcher-"));
	env = {
		CLAUDE_PLUGIN_ROOT: plugin("1.0.0"),
		CLAUDE_PLUGIN_DATA: join(dir, "data"),
	};
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test.skipIf(process.platform === "win32")(
	"a stable symlink follows the current plugin version",
	() => {
		const link = join(dir, "data", "collab-claude");
		expect(statuslineLauncherPath(env, "linux")).toBe(link);
		expect(refreshStatuslineLauncher(env, "linux")).toBe("updated");
		expect(readlinkSync(link)).toBe(binary("1.0.0"));
		expect(refreshStatuslineLauncher(env, "linux")).toBe("unchanged");
		// A plugin update: the next session start moves the link.
		env.CLAUDE_PLUGIN_ROOT = plugin("1.1.0");
		expect(refreshStatuslineLauncher(env, "linux")).toBe("updated");
		expect(readlinkSync(link)).toBe(binary("1.1.0"));
	},
);

test("Windows gets a .cmd launcher naming the .exe", () => {
	env.CLAUDE_PLUGIN_ROOT = plugin("2.0.0", ".exe");
	expect(refreshStatuslineLauncher(env, "win32")).toBe("updated");
	const cmd = join(dir, "data", WINDOWS_LAUNCHER_NAME);
	expect(readFileSync(cmd, "utf8")).toBe(
		`@"${binary("2.0.0", ".exe")}" %*\r\n`,
	);
	expect(refreshStatuslineLauncher(env, "win32")).toBe("unchanged");
});

test("skipped outside a plugin, without the binary, or for odd paths", () => {
	expect(refreshStatuslineLauncher({}, "linux")).toBe("skipped");
	expect(
		refreshStatuslineLauncher(
			{ ...env, CLAUDE_PLUGIN_ROOT: join(dir, "missing") },
			"linux",
		),
	).toBe("skipped");
	expect(
		refreshStatuslineLauncher(
			{ ...env, CLAUDE_PLUGIN_DATA: "relative" },
			"linux",
		),
	).toBe("skipped");
	expect(
		refreshStatuslineLauncher(
			{ ...env, CLAUDE_PLUGIN_DATA: `${dir}/a"b` },
			"linux",
		),
	).toBe("skipped");
});
