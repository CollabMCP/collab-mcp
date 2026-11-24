import { describe, expect, test } from "bun:test";
import type { Store } from "../store/store.ts";
import { startLogin } from "./login.ts";

describe("startLogin", () => {
	test("refuses a malformed device id before doing anything", async () => {
		const store = {} as Pick<Store, "db">;
		for (const deviceId of [
			"",
			"short",
			`${"A".repeat(21)}B`,
			`${"A".repeat(21)}=`,
		]) {
			await expect(startLogin({ store, deviceId })).rejects.toBeInstanceOf(
				TypeError,
			);
		}
	});
});
