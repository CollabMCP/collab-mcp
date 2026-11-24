import { expect, test } from "bun:test";
import { REDACTED, Redactor } from "./redact.ts";

test("registered secrets are removed by value", () => {
	const r = new Redactor();
	r.add("supersecretvalue123");
	const out = r.redact("a supersecretvalue123 b supersecretvalue123");
	expect(out).toBe(`a ${REDACTED} b ${REDACTED}`);
	expect(r.leaks(out)).toBe(false);
	expect(r.leaks("x supersecretvalue123")).toBe(true);
});

test("token shapes are removed without registration", () => {
	const r = new Redactor();
	expect(r.redact("key sk-ant-oat01-abcdefghijklmnop end")).toBe(
		`key ${REDACTED} end`,
	);
	expect(
		r.redact(
			"t=eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXZhbHVl",
		),
	).toBe(`t=${REDACTED}`);
	expect(r.redact("authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe(
		`authorization: Bearer ${REDACTED}`,
	);
});

test("short secrets are refused", () => {
	expect(() => new Redactor().add("short")).toThrow();
});
