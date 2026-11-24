import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaled } from "@collab-mcp/client-core/testing";
import {
	runConnector,
	SESSION_ID,
	type TestDevice,
	testDevice,
} from "./fixtures/device.ts";

let dev: TestDevice;
beforeEach(async () => {
	dev = await testDevice();
});
afterEach(() => dev.close());

describe("collab-claude statusline", () => {
	test("items waiting for the session, quickly", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		dev.deliver(bob, "task", { approval: true });
		const started = performance.now();
		const r = await runConnector(["statusline"], {
			env: dev.env,
			stdin: JSON.stringify({ session_id: SESSION_ID, model: {} }),
		});
		const ms = performance.now() - started;
		expect(r).toEqual({ code: 0, stdout: "collab: 2\n", stderr: "" });
		expect(ms).toBeLessThan(scaled(100));
	});

	test("shows a pause of the session or of the whole device", async () => {
		const seg = async (sid: string) =>
			(
				await runConnector(["statusline"], {
					env: dev.env,
					stdin: JSON.stringify({ session_id: sid }),
				})
			).stdout;
		dev.view.dispatcher.setInstancePaused(dev.instanceId, true);
		expect(await seg(SESSION_ID)).toBe("collab: paused\n");
		expect(await seg("elsewhere")).toBe("collab: 0\n");
		dev.view.dispatcher.setDevicePaused(true);
		expect(await seg(SESSION_ID)).toBe("collab: paused (all)\n");
		expect(await seg("elsewhere")).toBe("collab: paused (all)\n");
	});

	test("unknown session or no stdin: unread items of the device", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		const r = await runConnector(["statusline"], {
			env: dev.env,
			stdin: '{"session_id":"elsewhere"}',
		});
		expect(r.stdout).toBe("collab: 1\n");
		const none = await runConnector(["statusline"], {
			env: dev.env,
			stdin: "",
		});
		expect(none.stdout).toBe("collab: 1\n");
		// Stdin that never ends is not waited for.
		const stalled = await runConnector(["statusline"], {
			env: dev.env,
			stdin: null,
		});
		expect(stalled.stdout).toBe("collab: 1\n");
	});

	test("counts what the hooks report: acknowledged items are left out", async () => {
		const bob = dev.addContact("bob");
		const { itemId } = dev.deliver(bob, "message");
		dev.deliver(bob, "task");
		dev.view.dispatcher.acknowledge(
			{ senderDeviceId: bob, itemId },
			dev.instanceId,
		);
		const r = await runConnector(["statusline"], {
			env: dev.env,
			stdin: JSON.stringify({ session_id: SESSION_ID }),
		});
		expect(r.stdout).toBe("collab: 1\n");
	});

	test("after /clear (new session id): found by workspace, nothing rebound", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		dev.deliver(bob, "message");
		const r = await runConnector(["statusline", "--json"], {
			env: dev.env,
			stdin: JSON.stringify({ session_id: "after-clear", cwd: dev.root }),
		});
		expect(JSON.parse(r.stdout)).toEqual({ count: 2, scope: "session" });
		// Read-only: the hooks rebind, the status line never writes.
		expect(
			dev.view.dispatcher.findInstanceByHarnessSession("after-clear"),
		).toBeUndefined();
	});

	test("no store yet: 'collab: off', nothing created", async () => {
		const dir = mkdtempSync(join(tmpdir(), "collab-cc-sl-"));
		try {
			const r = await runConnector(["statusline"], {
				env: { COLLAB_DATA_DIR: join(dir, "data") },
				stdin: "{}",
			});
			expect(r).toEqual({ code: 0, stdout: "collab: off\n", stderr: "" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("--json prints the count as JSON", async () => {
		const r = await runConnector(["statusline", "--json"], {
			env: dev.env,
			stdin: JSON.stringify({ session_id: SESSION_ID }),
		});
		expect(JSON.parse(r.stdout)).toEqual({ count: 0, scope: "session" });
	});
});

describe("hook mode is decided by argv only", () => {
	test("a mistyped hook event stays silent and exits 0", async () => {
		for (const argv of [
			["hook", "stp"],
			["--bogus", "hook", "stop"],
		]) {
			const r = await runConnector(argv, { env: dev.env, stdin: "{}" });
			expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		}
	});

	test("COLLAB_HOOK_ADAPTER does not silence other commands", async () => {
		const r = await runConnector(["hok", "stop"], {
			env: { ...dev.env, COLLAB_HOOK_ADAPTER: "claude-code" },
			stdin: "{}",
		});
		expect(r.code).toBe(2);
		expect(r.stderr).not.toBe("");
	});

	test("the env var still selects the adapter inside hook mode", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		const r = await runConnector(["hook", "stop"], {
			env: { ...dev.env, COLLAB_HOOK_ADAPTER: "claude-code" },
			stdin: JSON.stringify({ session_id: SESSION_ID }),
		});
		expect(r.stdout).not.toBe("");
	});
});
