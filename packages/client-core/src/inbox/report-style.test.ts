import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../store/store.ts";
import {
	DEFAULT_REPORT_STYLE,
	isReportStyle,
	REPORT_STYLE_META_KEY,
	readReportStyle,
	writeReportStyle,
} from "./report-style.ts";

let dir: string;
let store: Store;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "collab-style-"));
	store = await openStore({ dataDir: join(dir, "data") });
});
afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

test("defaults to direct, stores interpreted, ignores unknown stored values", () => {
	expect(DEFAULT_REPORT_STYLE).toBe("direct");
	expect(readReportStyle(store.db)).toBe("direct");
	writeReportStyle(store.db, "interpreted");
	expect(readReportStyle(store.db)).toBe("interpreted");
	store.db.transaction((tx) =>
		tx
			.prepare("UPDATE meta SET value = 'loud' WHERE key = ?")
			.run(REPORT_STYLE_META_KEY),
	);
	expect(readReportStyle(store.db)).toBe("direct");
	expect(() => writeReportStyle(store.db, "loud" as never)).toThrow(RangeError);
	expect(isReportStyle("direct")).toBe(true);
	expect(isReportStyle("Direct")).toBe(false);
});
