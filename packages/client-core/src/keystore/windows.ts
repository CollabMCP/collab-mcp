import { Buffer } from "node:buffer";
import { join, win32 } from "node:path";
import {
	assertKeyRef,
	base64ToBytes,
	bytesToBase64,
	isBase64,
	WRAPPING_KEY_BYTES,
} from "./encoding.ts";
import { KeystoreError } from "./errors.ts";
import { readSecretFile, removeSecretFile, writeSecretFile } from "./file.ts";
import type { KeystoreBackend, SecretCommand, SecretRunner } from "./types.ts";

/** File name of the DPAPI-protected wrapping key with the given key reference. */
export function dpapiKeyFileName(keyRef: string): string {
	assertKeyRef(keyRef);
	return `wrapping-${keyRef}.key.dpapi`;
}

const DPAPI_ENTROPY = "collaboratormcp/wrapping-key/v1";

// TODO(windows): check on a Windows machine whether system-wide PowerShell
// transcription (GPO "Turn on PowerShell Transcription") or script block
// logging captures what these scripts write with [Console]::Out.Write. The
// Unprotect output is the plaintext wrapping key (base64); if transcripts
// record it, managed machines would keep the key in transcript files. If so,
// switch to a different channel (e.g. a .NET helper or a named pipe) or
// refuse DPAPI when transcription is enabled.
function dpapiScript(operation: "Protect" | "Unprotect"): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -AssemblyName System.Security",
		`$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
		"$data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
		`$out = [System.Security.Cryptography.ProtectedData]::${operation}($data, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
		"[Console]::Out.Write([Convert]::ToBase64String($out))",
	].join("\n");
}

/** Constant scripts: the only variable input (key or blob) arrives on stdin. */
export const DPAPI_PROTECT_SCRIPT = dpapiScript("Protect");
export const DPAPI_UNPROTECT_SCRIPT = dpapiScript("Unprotect");

export function buildDpapiCommand(file: string, script: string): SecretCommand {
	return {
		file,
		args: [
			"-NoProfile",
			"-NoLogo",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
	};
}

/** `C:\...`: drive-absolute, no UNC or drive-relative forms, no `..`. */
const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/;

/**
 * Absolute path of Windows PowerShell under %SystemRoot%\System32, or
 * undefined when SystemRoot is not a plain drive-absolute path. A bare
 * `powershell.exe` is never returned: Windows would search the current
 * directory (the user's project) before PATH.
 */
export function windowsPowerShellPath(
	env: Record<string, string | undefined>,
): string | undefined {
	const root = env.SystemRoot ?? env.SYSTEMROOT;
	if (
		!root ||
		!DRIVE_ABSOLUTE.test(root) ||
		root.split(/[\\/]/).includes("..")
	) {
		return undefined;
	}
	return win32.join(
		root,
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
}

export interface DpapiOptions {
	dataDir: string;
	env: Record<string, string | undefined>;
	run: SecretRunner;
	fileExists: (path: string) => boolean;
	timeoutMs: number;
	platform?: string;
}

/**
 * Windows: the wrapping key is protected with DPAPI (CurrentUser scope, fixed
 * entropy) through Windows PowerShell, and the protected blob is stored as a
 * file `wrapping-<keyRef>.key.dpapi` in the data dir. Only the same Windows
 * user on the same machine can unprotect it.
 */
export function createDpapiBackend(options: DpapiOptions): KeystoreBackend {
	const file = windowsPowerShellPath(options.env);
	const blobPath = (keyRef: string) =>
		join(options.dataDir, dpapiKeyFileName(keyRef));
	const platform = options.platform ?? "win32";
	const call = async (script: string, input: string): Promise<string> => {
		if (!file) {
			throw new KeystoreError(
				"keychain_unavailable",
				"SystemRoot is not set to an absolute path",
			);
		}
		const r = await options.run(buildDpapiCommand(file, script), {
			stdin: input,
			timeoutMs: options.timeoutMs,
		});
		const out = r.stdout.trim();
		if (!r.ok || !isBase64(out)) {
			throw new KeystoreError(
				"keychain_unavailable",
				r.timedOut ? "powershell timed out" : "DPAPI call failed",
			);
		}
		return out;
	};
	return {
		name: "windows-dpapi",
		kind: "keychain",
		available: async () => file !== undefined && options.fileExists(file),
		store: async (key, keyRef) => {
			const path = blobPath(keyRef);
			const blob = await call(DPAPI_PROTECT_SCRIPT, bytesToBase64(key));
			writeSecretFile(path, Buffer.from(blob, "ascii"), platform);
		},
		load: async (keyRef) => {
			const blob = Buffer.from(
				readSecretFile(blobPath(keyRef), platform),
			).toString("ascii");
			const key = base64ToBytes(
				await call(DPAPI_UNPROTECT_SCRIPT, blob.trim()),
			);
			if (key.length !== WRAPPING_KEY_BYTES) {
				key.fill(0);
				throw new KeystoreError(
					"key_invalid",
					"DPAPI key has the wrong length",
				);
			}
			return key;
		},
		remove: async (keyRef) => {
			removeSecretFile(blobPath(keyRef));
		},
	};
}
