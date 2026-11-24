import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	type ContactBook,
	createContactBook,
	openStore,
	type Store,
} from "@collab-mcp/client-core";
import { CliError } from "./errors.ts";
import { tempDir } from "./fixtures/io.ts";
import { resolveContact } from "./session.ts";

let root: ReturnType<typeof tempDir>;
let store: Store;
let book: ContactBook;

beforeEach(async () => {
	root = tempDir();
	store = await openStore({ dataDir: join(root.dir, "d") });
	book = createContactBook(store);
});
afterEach(() => {
	store.close();
	root.done();
});

/** A contact row as the contact book would have left it. */
function insert(
	id: string,
	name: string,
	keySource: "connect" | "server",
	status: "active" | "unverified" | "removed",
	reason: "server_missing" | "not_verified" | "user_removed" | null,
) {
	store.db
		.prepare(
			`INSERT INTO contacts (device_id, signing_public_key, encryption_public_key, key_source, local_name, status, status_reason, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
		)
		.run(
			id,
			new Uint8Array(32).fill(id.charCodeAt(0)),
			new Uint8Array(32).fill(1),
			keySource,
			name,
			status,
			reason,
		);
}

const GONE = `${"g".repeat(21)}A`;
const NEW = `${"n".repeat(21)}A`;

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return error instanceof CliError ? error.code : String(error);
	}
	return undefined;
}

describe("resolveContact and contacts the server no longer lists", () => {
	test("sending says so; rename and remove find it", () => {
		insert(GONE, "bob", "connect", "removed", "server_missing");
		expect(codeOf(() => resolveContact(book, "bob"))).toBe("contact_removed");
		expect(codeOf(() => resolveContact(book, GONE))).toBe("contact_removed");
		expect(resolveContact(book, "bob", { anyStatus: true }).deviceId).toBe(
			GONE,
		);
		expect(resolveContact(book, GONE, { anyStatus: true }).deviceId).toBe(GONE);
		// After the user's own removal it is gone from lookups.
		book.remove(GONE);
		expect(codeOf(() => resolveContact(book, "bob"))).toBe("contact_not_found");
		expect(codeOf(() => resolveContact(book, "bob", { anyStatus: true }))).toBe(
			"contact_not_found",
		);
	});

	test("a new device with the old name wins over the gone one", () => {
		insert(GONE, "bob", "connect", "removed", "server_missing");
		insert(NEW, "bob", "server", "unverified", "not_verified");
		expect(codeOf(() => resolveContact(book, "bob"))).toBe(
			"contact_not_trusted",
		);
		expect(resolveContact(book, "bob", { anyStatus: true }).deviceId).toBe(NEW);
		// The gone one is still reachable by its device id.
		expect(resolveContact(book, GONE, { anyStatus: true }).deviceId).toBe(GONE);
	});

	test("an unverified device the server stopped listing is not found", () => {
		insert(GONE, "bob", "server", "removed", "server_missing");
		expect(codeOf(() => resolveContact(book, "bob"))).toBe("contact_not_found");
	});
});
