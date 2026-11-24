// How an agent passes incoming items (messages, updates on sent tasks) on to
// the user: a device preference, harness independent, stored in `meta`.
//
// - `direct`: the content itself, quoted ("alice said: 'Hello!'").
// - `interpreted`: the gist in the agent's own words ("alice greeted you").

import type { Db } from "../store/db.ts";

export const REPORT_STYLES = ["direct", "interpreted"] as const;
export type ReportStyle = (typeof REPORT_STYLES)[number];

export const DEFAULT_REPORT_STYLE: ReportStyle = "direct";

/** Meta key of the preference; absent means DEFAULT_REPORT_STYLE. */
export const REPORT_STYLE_META_KEY = "report_style";

export function isReportStyle(value: unknown): value is ReportStyle {
	return (
		typeof value === "string" &&
		(REPORT_STYLES as readonly string[]).includes(value)
	);
}

/**
 * The stored style. Never throws: an unknown stored value or an unreadable
 * store reads as the default (a display preference, not a permission).
 */
export function readReportStyle(db: Pick<Db, "prepare">): ReportStyle {
	try {
		const row = db
			.prepare("SELECT value FROM meta WHERE key = ?")
			.get(REPORT_STYLE_META_KEY);
		return isReportStyle(row?.value) ? row.value : DEFAULT_REPORT_STYLE;
	} catch {
		return DEFAULT_REPORT_STYLE;
	}
}

export function writeReportStyle(db: Db, style: ReportStyle): void {
	if (!isReportStyle(style)) throw new RangeError("unknown report style");
	db.transaction((tx) => {
		tx.prepare(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
		).run(REPORT_STYLE_META_KEY, style);
	});
}
