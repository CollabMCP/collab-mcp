import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthError } from "./errors.ts";
import {
	OFFICIAL_SERVER_URL,
	officialServerUrlDefine,
	resolveServerUrl,
} from "./server-url.ts";

const OFFICIAL = "https://official.example";

describe("resolveServerUrl", () => {
	test("explicit argument wins over env and the compiled default", () => {
		expect(
			resolveServerUrl({
				explicit: "https://arg.example/",
				env: "https://env.example",
				official: OFFICIAL,
			}),
		).toEqual({ url: "https://arg.example", source: "argument" });
	});

	test("env wins over the compiled default", () => {
		expect(
			resolveServerUrl({ env: " https://env.example ", official: OFFICIAL }),
		).toEqual({ url: "https://env.example", source: "env" });
	});

	test("the compiled default is used last", () => {
		expect(resolveServerUrl({ env: "  ", official: OFFICIAL })).toEqual({
			url: OFFICIAL,
			source: "official",
		});
	});

	test("nothing set: undefined", () => {
		expect(resolveServerUrl({ explicit: "", official: "" })).toBeUndefined();
	});

	test("an invalid value throws instead of falling through", () => {
		for (const options of [
			{ explicit: "http://arg.example", official: OFFICIAL },
			{ env: "not a url", official: OFFICIAL },
			{ official: "https://user:pw@official.example" },
		]) {
			expect(() => resolveServerUrl(options)).toThrow(AuthError);
		}
	});

	test("from source the compiled default is empty", () => {
		expect(OFFICIAL_SERVER_URL).toBe("");
		expect(resolveServerUrl({})).toBeUndefined();
	});
});

describe("officialServerUrlDefine", () => {
	test("normalizes and validates the build-time value", () => {
		expect(officialServerUrlDefine("https://official.example/")).toEqual({
			COLLAB_OFFICIAL_SERVER_URL: '"https://official.example"',
		});
		expect(officialServerUrlDefine(undefined)).toEqual({
			COLLAB_OFFICIAL_SERVER_URL: '""',
		});
		expect(() => officialServerUrlDefine("http://official.example")).toThrow(
			AuthError,
		);
	});

	const dir = mkdtempSync(join(tmpdir(), "collab-official-url-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("a bundle built with the define has the compiled default", async () => {
		const result = await Bun.build({
			entrypoints: [join(import.meta.dir, "server-url.ts")],
			outdir: dir,
			target: "bun",
			define: officialServerUrlDefine(OFFICIAL),
		});
		expect(result.success).toBe(true);
		const mod = (await import(
			join(dir, "server-url.js")
		)) as typeof import("./server-url.ts");
		expect(mod.OFFICIAL_SERVER_URL).toBe(OFFICIAL);
		expect(mod.resolveServerUrl({})).toEqual({
			url: OFFICIAL,
			source: "official",
		});
	});
});
