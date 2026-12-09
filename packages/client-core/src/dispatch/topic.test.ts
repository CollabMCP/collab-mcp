import { describe, expect, test } from "bun:test";
import { repoName, scoreTopic, words } from "./topic.ts";

describe("words", () => {
	test("NFKC, lowercase, camelCase, separators, short and stop words", () => {
		expect([...words("The ParserBug in HTTPServer, v2 & 42")]).toEqual([
			"parser",
			"bug",
			"http",
			"server",
			"42",
		]);
		expect([...words("\uff21\uff30\uff29 release")]).toEqual([
			"api",
			"release",
		]);
		expect(words("a an of to").size).toBe(0);
		// Combining marks stay in their word.
		expect([
			...words(
				"\u0939\u093f\u0928\u094d\u0926\u0940 \u0905\u0928\u0941\u0935\u093e\u0926",
			),
		]).toEqual([
			"\u0939\u093f\u0928\u094d\u0926\u0940",
			"\u0905\u0928\u0941\u0935\u093e\u0926",
		]);
		expect([...words("\u0130stanbul office")]).toEqual([
			"i\u0307stanbul",
			"office",
		]);
	});
});

describe("repoName", () => {
	test("takes the last path segment without .git", () => {
		expect(repoName("git@github.com:org/parser.git")).toBe("parser");
		expect(repoName("https://example.com/org/web-app/")).toBe("web-app");
		expect(repoName("parser")).toBe("parser");
	});
});

describe("scoreTopic", () => {
	const session = (focus: string | null, folders: string[] = []) => ({
		focus,
		folderNames: folders,
		repoNames: [],
	});
	test("focus words 2, folder words 1, generic folder words 0", () => {
		expect(scoreTopic("release api", session("api release"))?.score).toBe(4);
		expect(scoreTopic("release api", session(null, ["api"]))).toBeNull();
		expect(
			scoreTopic("importer release", session(null, ["importer"]))?.score,
		).toBe(1);
		expect(
			scoreTopic("importer release", session("release", ["importer"])),
		).toEqual({ score: 3, via: { kind: "focus", text: "release" } });
	});
	test("a repository name match says so", () => {
		expect(
			scoreTopic("parser crash", {
				focus: null,
				folderNames: ["x"],
				repoNames: ["parser"],
			}),
		).toEqual({ score: 1, via: { kind: "repository", name: "parser" } });
	});
	test("a topic without words matches nothing", () => {
		expect(scoreTopic("the of", session("the of"))).toBeNull();
	});
});
