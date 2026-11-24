import { describe, expect, test } from "bun:test";
import {
	APP_NAME,
	checkNotifyInput,
	composeNotification,
	itemCount,
	MAX_SENDER_LENGTH,
} from "./compose.ts";
import type { NotifyInput } from "./types.ts";

const ch = (...codes: number[]) => String.fromCodePoint(...codes);

function body(input: Partial<NotifyInput>): string | undefined {
	return composeNotification({
		id: "msg-1",
		senderName: "Ada",
		kind: "message",
		...input,
	} as NotifyInput)?.body;
}

describe("composeNotification", () => {
	test("uses fixed templates and the fixed app title", () => {
		const n = composeNotification({
			id: "task_1",
			senderName: "Ada",
			kind: "task",
		});
		expect(n?.title).toBe(APP_NAME);
		expect(n?.body).toBe("New task from Ada");
		expect(n?.tag).toBe("task_1");
		expect(body({ kind: "message" })).toBe("New message from Ada");
		expect(body({ kind: "result" })).toBe("Task result from Ada");
		expect(body({ kind: "question" })).toBe("New question from Ada");
		expect(body({ kind: "items", count: 5 })).toBe("5 new items from Ada");
		expect(body({ kind: "items", count: 1 })).toBe("1 new item from Ada");
		expect(body({ kind: "items", count: 5000 })).toBe(
			"999+ new items from Ada",
		);
		expect(body({ kind: "items" })).toBe("New items from Ada");
		expect(body({ kind: "items", count: -1 })).toBe("New items from Ada");
		expect(body({ kind: "items", count: 1.5 })).toBe("New items from Ada");
	});

	test("omits the sender when it is empty after sanitizing", () => {
		expect(body({ senderName: "" })).toBe("New message");
		expect(body({ senderName: `\n${ch(0x200b)}\t` })).toBe("New message");
		expect(body({ senderName: 42 as unknown as string })).toBe("New message");
	});

	test("sanitizes and truncates the sender name", () => {
		const out = body({ senderName: `Ev${ch(0x202e)}e\nNew task from Bob` });
		expect(out).toBe("New message from Eve New task from Bob");
		const long = body({ senderName: "x".repeat(500) }) ?? "";
		expect(long).toBe(
			`New message from ${"x".repeat(MAX_SENDER_LENGTH - 3)}...`,
		);
	});

	test("rejects bad ids and kinds", () => {
		const ok = { id: "a", senderName: "Ada", kind: "task" };
		expect(checkNotifyInput(ok)).toBeUndefined();
		expect(checkNotifyInput({ ...ok, id: "" })).toBeDefined();
		expect(checkNotifyInput({ ...ok, id: "x".repeat(300) })).toBeDefined();
		expect(checkNotifyInput({ ...ok, id: 1 })).toBeDefined();
		expect(checkNotifyInput({ ...ok, kind: "content" })).toBeDefined();
		expect(checkNotifyInput({ ...ok, kind: undefined })).toBeDefined();
		expect(checkNotifyInput(null)).toBeDefined();
		expect(checkNotifyInput("x")).toBeDefined();
		expect(
			composeNotification({ ...ok, kind: "body" } as unknown as NotifyInput),
		).toBeUndefined();
	});

	test("extra fields such as message text are never shown", () => {
		const secret = "decrypted secret text";
		const n = composeNotification({
			id: "m",
			senderName: "Ada",
			kind: "message",
			title: secret,
			body: secret,
			text: secret,
		} as unknown as NotifyInput);
		expect(JSON.stringify(n)).not.toContain("secret");
	});
});

test("itemCount", () => {
	expect(itemCount({ id: "a", senderName: "", kind: "task" })).toBe(1);
	expect(itemCount({ id: "a", senderName: "", kind: "items", count: 7 })).toBe(
		7,
	);
	expect(itemCount({ id: "a", senderName: "", kind: "items" })).toBe(1);
});
