// Windows ACLs for the data dir. POSIX modes do not exist there; the default
// %APPDATA%\collaboratormcp inherits a per-user ACL, but a COLLAB_DATA_DIR
// elsewhere (for example C:\collab, which inherits "Authenticated Users:
// Modify" from the drive root) would let other local users read device.db
// and the key file. So:
// - a data dir this process creates gets an explicit owner-only ACL
//   (inheritance removed, full control for the current user only, inherited
//   by every file and directory created inside: device.db, the key file
//   fallback, review files, hook state);
// - every open checks the ACL with icacls and treats access for broad groups
//   (Everyone, Users, Authenticated Users) as a permission problem (fail
//   closed unless COLLAB_ALLOW_INSECURE_DIR=1).
//
// Limitation: icacls prints localized group names, so the broad-group check
// only recognizes the English names (and the well-known SIDs when icacls
// cannot resolve them). On other display languages it can miss a broad ACL;
// the user guide gives the manual hardening command.

import { spawnSync } from "node:child_process";

export interface AclRunResult {
	status: number | null;
	stdout: string;
}

/** Runs a program without a shell; tests inject a fake. */
export type AclRunner = (file: string, args: readonly string[]) => AclRunResult;

export const spawnAclRunner: AclRunner = (file, args) => {
	try {
		const r = spawnSync(file, [...args], {
			shell: false,
			windowsHide: true,
			encoding: "utf8",
			timeout: 10_000,
		});
		return { status: r.status, stdout: String(r.stdout ?? "") };
	} catch {
		return { status: null, stdout: "" };
	}
};

export interface AclOptions {
	env: Record<string, string | undefined>;
	runner?: AclRunner;
}

/** icacls.exe from System32 (never from PATH). */
export function icaclsPath(env: Record<string, string | undefined>): string {
	const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
	return `${root}\\System32\\icacls.exe`;
}

const NAME = /^[^\s"\\/:*?<>|]{1,104}$/;

/** `DOMAIN\user` of the current user, or undefined when the env does not say. */
export function windowsAccount(
	env: Record<string, string | undefined>,
): string | undefined {
	const user = env.USERNAME;
	if (!user || !NAME.test(user)) return undefined;
	const domain = env.USERDOMAIN;
	return domain && NAME.test(domain) ? `${domain}\\${user}` : user;
}

/**
 * Sets an owner-only ACL on `path`: inheritance removed, full control for
 * the current user, inherited by new files and subdirectories. False when it
 * could not be set.
 */
export function restrictWindowsAcl(path: string, options: AclOptions): boolean {
	const account = windowsAccount(options.env);
	if (!account) return false;
	const run = options.runner ?? spawnAclRunner;
	const r = run(icaclsPath(options.env), [
		path,
		"/inheritance:r",
		"/grant:r",
		`${account}:(OI)(CI)F`,
	]);
	return r.status === 0;
}

/** Groups that mean "other local users" (English names and well-known SIDs). */
export const BROAD_PRINCIPALS = [
	"Everyone",
	"BUILTIN\\Users",
	"NT AUTHORITY\\Authenticated Users",
	"Authenticated Users",
	"S-1-1-0",
	"S-1-5-32-545",
	"S-1-5-11",
] as const;

export type AclCheck =
	| { status: "ok" }
	| { status: "broad"; principal: string }
	| { status: "unknown" };

/** Reads the ACL of `path` with icacls and looks for broad groups. */
export function checkWindowsAcl(path: string, options: AclOptions): AclCheck {
	const run = options.runner ?? spawnAclRunner;
	const r = run(icaclsPath(options.env), [path]);
	if (r.status !== 0 || r.stdout.trim() === "") return { status: "unknown" };
	// Lines look like `C:\collab BUILTIN\Users:(I)(OI)(CI)(RX)`; the first
	// line starts with the path, the others with spaces.
	const body = r.stdout.split(path).join(" ");
	for (const principal of BROAD_PRINCIPALS) {
		const at = body.toLowerCase().indexOf(`${principal.toLowerCase()}:(`);
		if (at < 0) continue;
		const before = at === 0 ? " " : body[at - 1];
		// A whole principal name, not the end of a longer one.
		if (before === " " || before === "\t" || before === "*") {
			return { status: "broad", principal };
		}
	}
	return { status: "ok" };
}
