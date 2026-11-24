import { describe, expect, test } from "bun:test";
import {
	browserCommand,
	escapeForCmd,
	isOpenableUrl,
	safeUrl,
	WSL_RUNDLL32,
} from "./browser.ts";

const URL_WITH_QUERY =
	"https://example.com/oauth/authorize?client_id=collab-mcp&state=a%2Fb&x=(1)";
const SAFE_QUERY =
	"https://example.com/oauth/authorize?client_id=collab-mcp&state=a%2Fb&x=%281%29";

const where = (
	platform: string,
	commands: string[],
	isWsl?: boolean,
	executables: string[] = [],
): Parameters<typeof browserCommand>[1] => ({
	platform,
	env: {},
	hasCommand: (name) => commands.includes(name),
	isExecutable: (path) => executables.includes(path),
	...(isWsl !== undefined ? { isWsl } : {}),
});

describe("browser launcher", () => {
	test("only plain http(s) URLs are opened", () => {
		expect(isOpenableUrl(URL_WITH_QUERY)).toBe(true);
		expect(isOpenableUrl("http://127.0.0.1:8080/login")).toBe(true);
		for (const bad of [
			"file:///etc/passwd",
			"javascript:alert(1)",
			"https://example.com/a b",
			'https://example.com/"x',
			"https://example.com/\n",
			"-https://x",
			"",
		]) {
			expect(isOpenableUrl(bad)).toBe(false);
			expect(safeUrl(bad)).toBeUndefined();
			expect(browserCommand(bad, where("linux", ["xdg-open"]))).toBeUndefined();
		}
	});

	test("characters outside the strict safe set are percent-encoded", () => {
		expect(safeUrl(URL_WITH_QUERY)).toBe(SAFE_QUERY);
		expect(safeUrl("https://evil.example/$(calc)")).toBe(
			"https://evil.example/%24%28calc%29",
		);
		expect(safeUrl("https://x.example/a;b,c!d*e'f")).toBe(
			"https://x.example/a%3Bb%2Cc%21d%2Ae%27f",
		);
		expect(safeUrl("https://x.example/?p=%41%zz%")).toBe(
			"https://x.example/?p=%41%25zz%25",
		);
		expect(safeUrl("http://127.0.0.1:8080/login?a=1&b=2#frag")).toBe(
			"http://127.0.0.1:8080/login?a=1&b=2#frag",
		);
	});

	test("one launcher per platform, the URL as a single argument", () => {
		expect(browserCommand(URL_WITH_QUERY, where("darwin", []))).toEqual({
			file: "open",
			args: [SAFE_QUERY],
		});
		expect(
			browserCommand(URL_WITH_QUERY, where("linux", ["xdg-open"], false)),
		).toEqual({ file: "xdg-open", args: [SAFE_QUERY] });
		expect(browserCommand(URL_WITH_QUERY, where("linux", [], false))).toBe(
			undefined,
		);
		expect(browserCommand(URL_WITH_QUERY, where("win32", []))).toEqual({
			file: "C:\\Windows\\System32\\rundll32.exe",
			args: ["url.dll,FileProtocolHandler", SAFE_QUERY],
		});
		expect(
			browserCommand(URL_WITH_QUERY, {
				...where("win32", []),
				env: { SystemRoot: "D:\\Win" },
			}),
		).toEqual({
			file: "D:\\Win\\System32\\rundll32.exe",
			args: ["url.dll,FileProtocolHandler", SAFE_QUERY],
		});
	});

	test("WSL uses rundll32 by absolute path, never wslview; then cmd.exe, then xdg-open", () => {
		expect(
			browserCommand(
				URL_WITH_QUERY,
				where("linux", ["wslview", "cmd.exe", "xdg-open"], true, [
					WSL_RUNDLL32,
				]),
			),
		).toEqual({
			file: WSL_RUNDLL32,
			args: ["url.dll,FileProtocolHandler", SAFE_QUERY],
		});
		expect(
			browserCommand(
				URL_WITH_QUERY,
				where("linux", ["wslview", "cmd.exe"], true),
			),
		).toEqual({
			file: "cmd.exe",
			args: ["/d", "/c", "start", escapeForCmd(SAFE_QUERY)],
		});
		expect(
			browserCommand(
				URL_WITH_QUERY,
				where("linux", ["wslview", "xdg-open"], true),
			),
		).toEqual({ file: "xdg-open", args: [SAFE_QUERY] });
	});

	test("cmd.exe metacharacters are escaped", () => {
		expect(escapeForCmd("https://x/?a=1&b=%41(c)|d^e!f<g>")).toBe(
			"https://x/?a=1^&b=^%41^(c^)^|d^^e^!f^<g^>",
		);
	});
});
