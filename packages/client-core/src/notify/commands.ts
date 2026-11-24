// Pure builders for the OS commands that show a notification. They only accept
// ComposedNotification (fixed templates plus a sanitized sender name), and even
// that text is never interpolated into script source: macOS gets it as osascript
// argv, Linux as notify-send argv, Windows as base64 literals that cannot
// terminate a string, inside a script sent on stdin.

import { Buffer } from "node:buffer";
import { APP_NAME, type ComposedNotification } from "./compose.ts";
import type { CommandSpec } from "./types.ts";

// --- macOS ---------------------------------------------------------------------

export const OSASCRIPT_PATH = "/usr/bin/osascript";

/** Constant AppleScript. The text arrives through the run handler's argv. */
export const OSASCRIPT_LINES = [
	"on run argv",
	"display notification (item 3 of argv) with title (item 2 of argv)",
	"end run",
] as const;

/**
 * Fixed first script argument. Together with the "--" before it, option parsing
 * ends before any variable text, whether or not getopt permutes arguments.
 */
export const OSASCRIPT_ARGV_SENTINEL = "collab-notify";

export function buildMacCommand(
	n: ComposedNotification,
	file: string = OSASCRIPT_PATH,
): CommandSpec {
	const args: string[] = [];
	for (const line of OSASCRIPT_LINES) args.push("-e", line);
	args.push("--", OSASCRIPT_ARGV_SENTINEL, n.title, n.body);
	return { file, args };
}

// --- Linux (libnotify) -------------------------------------------------------------

/** Some daemons render Pango/HTML-like markup in the body and even the summary. */
export function escapeNotifyMarkup(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function buildLinuxCommand(
	n: ComposedNotification,
	file = "notify-send",
): CommandSpec {
	return {
		file,
		// "--" ends option parsing so text starting with "-" is never an option.
		args: [
			`--app-name=${APP_NAME}`,
			"--urgency=normal",
			"--",
			escapeNotifyMarkup(n.title),
			escapeNotifyMarkup(n.body),
		],
	};
}

// --- Windows / WSL (toast via Windows PowerShell 5.1) -------------------------------

/**
 * AppUserModelID of Windows PowerShell. It is registered on every stock Windows
 * 10/11 install, so toasts shown under it are displayed without registering our
 * own app (an unregistered id is silently dropped).
 */
export const POWERSHELL_APP_ID =
	"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

/**
 * Arguments for PowerShell. The script comes on stdin ("-Command -"), so it is
 * not on any command line (argv, WSL interop process, process auditing).
 */
export const POWERSHELL_ARGS = [
	"-NoProfile",
	"-NoLogo",
	"-NonInteractive",
	"-Command",
	"-",
] as const;

/** The statement that displays the toast; tests swap it to print the XML. */
export const TOAST_SHOW_STATEMENT =
	"[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)";

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Base64 of UTF-8 text, as a single-quoted literal. The alphabet cannot contain
 * a PowerShell quote, and the script stays pure ASCII (stdin is read in the
 * console code page).
 */
export function toBase64Literal(text: string): string {
	const encoded = Buffer.from(text, "utf8").toString("base64");
	if (!BASE64.test(encoded)) throw new Error("unexpected base64 output");
	return `'${encoded}'`;
}

/**
 * The PowerShell source. Only base64 literals vary between calls. It is a single
 * line: "-Command -" runs stdin line by line, so a multi-line block would need
 * extra terminators, and a single try/catch gives one exit code for the whole run.
 * No cmdlet from an autoloaded module is used ([void], ::new() instead of
 * Out-Null/New-Object), so module autoloading can stay off.
 */
export function buildToastScript(
	n: ComposedNotification,
	show: string = TOAST_SHOW_STATEMENT,
): string {
	const statements = [
		"$ProgressPreference = 'SilentlyContinue'",
		"$PSModuleAutoLoadingPreference = 'None'",
		"$ErrorActionPreference = 'Stop'",
		"function D([string]$s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }",
		`$title = D ${toBase64Literal(n.title)}`,
		`$body = D ${toBase64Literal(n.body)}`,
		`$tag = D ${toBase64Literal(n.tag)}`,
		`$appId = D ${toBase64Literal(POWERSHELL_APP_ID)}`,
		"[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
		"[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
		"$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()",
		`$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text></text><text></text></binding></visual></toast>')`,
		"$nodes = $xml.GetElementsByTagName('text')",
		// Text nodes, not XML string building: text cannot add elements or attributes.
		"[void]$nodes.Item(0).AppendChild($xml.CreateTextNode($title))",
		"[void]$nodes.Item(1).AppendChild($xml.CreateTextNode($body))",
		"$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
		`$toast.Group = '${APP_NAME}'`,
		"if ($tag.Length -gt 0) { $toast.Tag = $tag }",
		show,
	];
	return `try { ${statements.join("; ")} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\nexit 0\n`;
}

export function buildWindowsToastCommand(
	n: ComposedNotification,
	file: string,
	cwd?: string,
): CommandSpec {
	const spec: CommandSpec = {
		file,
		args: [...POWERSHELL_ARGS],
		stdin: buildToastScript(n),
	};
	if (cwd !== undefined) spec.cwd = cwd;
	return spec;
}
