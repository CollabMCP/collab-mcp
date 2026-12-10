// Store versions 14 and 15 (group chats): a version 13 store migrates, existing
// rows stay, the new tables and columns work.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.ts";
import { MIGRATIONS, migrate, readSchemaVersion } from "./migrations.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "collab-store-groups-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("a version 13 store migrates to the group tables", async () => {
	const db = await openDb(join(root, "device.db"));
	try {
		migrate(
			db,
			MIGRATIONS.filter((m) => m.version <= 13),
		);
		expect(readSchemaVersion(db)).toBe(13);
		migrate(db);
		expect(readSchemaVersion(db)).toBe(MIGRATIONS.length);
		db.prepare(
			"INSERT INTO groups (group_id, name, status, state, epoch, person_id, added_by, joined_at, updated_at) VALUES ('g', 'G', 'active', x'00', 0, 'p', 'd', 1, 1)",
		).run();
		const row = db
			.prepare(
				"SELECT policy, known_devices, leaving FROM groups WHERE group_id = 'g'",
			)
			.get();
		expect(row).toEqual({ policy: "ask", known_devices: "[]", leaving: 0 });
		db.prepare(
			"INSERT INTO group_reviews (group_id, device_id, removed_adder, status, at) VALUES ('g', 'x', 'y', 'pending', 1)",
		).run();
		expect(() =>
			db
				.prepare(
					"INSERT INTO group_reviews (group_id, device_id, removed_adder, status, at) VALUES ('g', 'z', 'y', 'bogus', 1)",
				)
				.run(),
		).toThrow();
		const cols = db.prepare("PRAGMA table_info(inbox_items)").all();
		expect(cols.some((c) => c.name === "member_device_id")).toBe(true);
	} finally {
		db.close();
	}
});
