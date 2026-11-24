// Test helper, deliberately not exported from the package: production code
// must use a directory backed by locally confirmed contact records.

import type { ContactDirectory, ContactRecord } from "./contacts.ts";

/** A fixed in-memory directory, for tests only. */
export function staticContactDirectory(
	entries: Readonly<Record<string, ContactRecord>>,
): ContactDirectory {
	const map = new Map(Object.entries(entries));
	return { lookup: (deviceId) => map.get(deviceId) };
}
