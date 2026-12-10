import type { Db } from "./db.ts";
import { StoreError } from "./errors.ts";

export interface Migration {
	/** Consecutive, starting at 1. Never renumber or edit a released migration. */
	version: number;
	name: string;
	up(db: Db): void;
}

/**
 * Ordered list of all schema migrations. Append only; see README.md in this
 * directory. Layout changes must stay backward compatible for older processes
 * that are still running (add tables/columns, never drop or repurpose).
 */
export const MIGRATIONS: readonly Migration[] = [
	{
		version: 1,
		name: "initial device store",
		up(db) {
			db.exec(`
				CREATE TABLE meta (
					key TEXT PRIMARY KEY NOT NULL,
					value TEXT NOT NULL
				);

				CREATE TABLE device (
					singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
					device_id TEXT NOT NULL,
					signing_public_key BLOB NOT NULL CHECK (length(signing_public_key) = 32),
					encryption_public_key BLOB NOT NULL CHECK (length(encryption_public_key) = 32),
					wrapped_keys BLOB NOT NULL,
					key_storage TEXT NOT NULL CHECK (key_storage IN ('keychain', 'file')),
					key_ref TEXT NOT NULL CHECK (length(key_ref) = 32 AND key_ref NOT GLOB '*[^0-9a-f]*'),
					key_fallback_reason TEXT CHECK (key_fallback_reason IS NULL OR length(key_fallback_reason) <= 512),
					created_at INTEGER NOT NULL
				);

				CREATE TABLE account (
					singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
					server_url TEXT NOT NULL,
					account_id TEXT NOT NULL,
					token TEXT NOT NULL,
					token_expires_at INTEGER,
					updated_at INTEGER NOT NULL
				);

				CREATE TABLE notifications_sent (
					id TEXT PRIMARY KEY NOT NULL,
					created_at INTEGER NOT NULL
				);
				CREATE INDEX notifications_sent_created_at ON notifications_sent (created_at);
			`);
		},
	},
	{
		version: 2,
		name: "policy rules",
		up(db) {
			// One rule per (scope, action). scope_value is the contact device id
			// (22 base64url characters, canonical last character), the group name
			// (lowercase word), or '' for the default scope. `action` has only a
			// length CHECK, no CHECK on the value, so newer clients can add actions
			// (and groups); readers skip actions and groups they do not know. A
			// deny rule never carries a result check. STRICT (SQLite >= 3.37)
			// rejects values of the wrong type instead of storing them as text.
			// meta 'policy_revision' (decimal text) is incremented on every rule
			// write, so a decision taken earlier (an always-allow approval, an open
			// change prompt) can tell whether any rule changed since.
			db.exec(`
				CREATE TABLE policy_rules (
					scope_kind TEXT NOT NULL CHECK (scope_kind IN ('contact', 'group', 'default')),
					scope_value TEXT NOT NULL,
					action TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 64),
					effect TEXT NOT NULL CHECK (effect IN ('allow', 'ask', 'deny')),
					result_check INTEGER NOT NULL CHECK (result_check IN (0, 1)),
					created_at INTEGER NOT NULL CHECK (created_at >= 0),
					created_by TEXT NOT NULL CHECK (created_by IN ('user', 'default')),
					PRIMARY KEY (scope_kind, scope_value, action),
					CHECK (scope_kind <> 'default' OR scope_value = ''),
					CHECK (scope_kind <> 'contact' OR (
						length(scope_value) = 22
						AND scope_value NOT GLOB '*[^A-Za-z0-9_-]*'
						AND substr(scope_value, 22, 1) IN ('A', 'Q', 'g', 'w')
					)),
					CHECK (scope_kind <> 'group' OR (
						length(scope_value) BETWEEN 1 AND 64
						AND scope_value GLOB '[a-z]*'
						AND scope_value NOT GLOB '*[^a-z0-9_]*'
					)),
					CHECK (effect <> 'deny' OR result_check = 0)
				) STRICT;

				INSERT INTO meta (key, value) VALUES ('policy_revision', '0');
			`);
			// Built-in defaults: messages allowed, tasks asked with result check.
			const insert = db.prepare(
				"INSERT INTO policy_rules (scope_kind, scope_value, action, effect, result_check, created_at, created_by) VALUES ('default', '', ?, ?, ?, ?, 'default')",
			);
			const now = Date.now();
			insert.run("message", "allow", 0, now);
			insert.run("task", "ask", 1, now);
		},
	},
	{
		version: 3,
		name: "dispatcher: instances, dispatch items, thread history, pins, events",
		up(db) {
			// See ../dispatch/README.md for the meaning of each table.
			db.exec(`
				CREATE TABLE dispatch_settings (
					key TEXT PRIMARY KEY NOT NULL,
					value TEXT NOT NULL
				);

				CREATE TABLE dispatch_instances (
					instance_id TEXT PRIMARY KEY NOT NULL,
					display_name TEXT NOT NULL,
					display_name_key TEXT NOT NULL UNIQUE,
					folders TEXT NOT NULL DEFAULT '[]',
					git_remotes TEXT NOT NULL DEFAULT '[]',
					can_prompt INTEGER NOT NULL DEFAULT 0 CHECK (can_prompt IN (0, 1)),
					accepts_unattended_tasks INTEGER NOT NULL DEFAULT 0 CHECK (accepts_unattended_tasks IN (0, 1)),
					harness TEXT NOT NULL DEFAULT '',
					harness_session_id TEXT,
					last_user_activity_at INTEGER,
					registered_at INTEGER NOT NULL,
					last_heartbeat_at INTEGER NOT NULL,
					gone_at INTEGER
				);
				CREATE UNIQUE INDEX dispatch_instances_harness_session ON dispatch_instances (harness_session_id)
					WHERE harness_session_id IS NOT NULL;

				CREATE TABLE dispatch_items (
					item_id TEXT NOT NULL,
					thread_id TEXT NOT NULL,
					kind TEXT NOT NULL CHECK (kind IN ('message', 'task')),
					sender_device_id TEXT NOT NULL,
					needs_dialog INTEGER NOT NULL CHECK (needs_dialog IN (0, 1)),
					hints TEXT NOT NULL DEFAULT '{}',
					created_at INTEGER NOT NULL,
					state TEXT NOT NULL CHECK (state IN ('unassigned', 'assigned', 'acknowledged', 'claimed', 'done')),
					assigned_instance TEXT,
					assigned_at INTEGER,
					assigned_by_rule TEXT,
					explanation TEXT,
					ignored_by TEXT NOT NULL DEFAULT '[]',
					done_at INTEGER,
					PRIMARY KEY (sender_device_id, item_id)
				);
				CREATE INDEX dispatch_items_state ON dispatch_items (state, assigned_at);
				CREATE INDEX dispatch_items_instance ON dispatch_items (assigned_instance, state);
				CREATE INDEX dispatch_items_thread ON dispatch_items (sender_device_id, thread_id);
				CREATE INDEX dispatch_items_done ON dispatch_items (done_at) WHERE done_at IS NOT NULL;

				CREATE TABLE dispatch_thread_history (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					sender_device_id TEXT NOT NULL,
					thread_id TEXT NOT NULL,
					item_id TEXT,
					instance_id TEXT NOT NULL,
					action TEXT NOT NULL CHECK (action IN ('assigned', 'acknowledged', 'claimed', 'taken', 'handled')),
					at INTEGER NOT NULL
				);
				CREATE INDEX dispatch_thread_history_thread ON dispatch_thread_history (sender_device_id, thread_id, at);
				CREATE INDEX dispatch_thread_history_at ON dispatch_thread_history (at);

				CREATE TABLE dispatch_pins (
					sender_device_id TEXT NOT NULL,
					thread_id TEXT NOT NULL,
					target_kind TEXT NOT NULL CHECK (target_kind IN ('folder', 'instance')),
					target TEXT NOT NULL,
					target_label TEXT NOT NULL,
					note TEXT,
					created_at INTEGER NOT NULL,
					created_by TEXT,
					PRIMARY KEY (sender_device_id, thread_id)
				);
				CREATE INDEX dispatch_pins_target ON dispatch_pins (target_kind, target);

				CREATE TABLE dispatch_events (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					at INTEGER NOT NULL,
					type TEXT NOT NULL,
					item_id TEXT,
					sender_device_id TEXT,
					thread_id TEXT,
					instance_id TEXT,
					previous_instance_id TEXT,
					rule TEXT,
					explanation TEXT NOT NULL,
					reason TEXT,
					note TEXT
				);
				CREATE INDEX dispatch_events_at ON dispatch_events (at);
			`);
		},
	},
	{
		version: 4,
		name: "networking: login state, contacts, inbox, sent items",
		up(db) {
			// Account row (version 1) gains the login state. The row may exist
			// with account_id = '' and token = '' when only the server is
			// configured. refresh_lease_* serializes token refresh across the
			// processes of the device (see ../auth/tokens.ts). Contacts, inbox
			// and sent items: see ../contacts and ../inbox.
			db.exec(`
				ALTER TABLE account ADD COLUMN refresh_token TEXT;
				ALTER TABLE account ADD COLUMN client_id TEXT;
				ALTER TABLE account ADD COLUMN issuer TEXT;
				ALTER TABLE account ADD COLUMN authorization_endpoint TEXT;
				ALTER TABLE account ADD COLUMN token_endpoint TEXT;
				ALTER TABLE account ADD COLUMN token_obtained_at INTEGER;
				ALTER TABLE account ADD COLUMN login_required INTEGER NOT NULL DEFAULT 0;
				ALTER TABLE account ADD COLUMN refresh_lease_owner TEXT;
				ALTER TABLE account ADD COLUMN refresh_lease_until INTEGER;
				ALTER TABLE account ADD COLUMN device_registered_at INTEGER;

				CREATE TABLE contacts (
					device_id TEXT PRIMARY KEY NOT NULL CHECK (
						length(device_id) = 22
						AND device_id NOT GLOB '*[^A-Za-z0-9_-]*'
						AND substr(device_id, 22, 1) IN ('A', 'Q', 'g', 'w')
					),
					signing_public_key BLOB NOT NULL CHECK (length(signing_public_key) = 32),
					encryption_public_key BLOB NOT NULL CHECK (length(encryption_public_key) = 32),
					key_source TEXT NOT NULL CHECK (key_source IN ('server', 'connect')),
					local_name TEXT NOT NULL DEFAULT '' CHECK (length(local_name) <= 64),
					own_device_label TEXT CHECK (own_device_label IS NULL OR length(own_device_label) BETWEEN 1 AND 64),
					own_device_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (own_device_confirmed IN (0, 1)),
					server_display_name TEXT NOT NULL DEFAULT '' CHECK (length(server_display_name) <= 256),
					same_account_hint INTEGER NOT NULL DEFAULT 0 CHECK (same_account_hint IN (0, 1)),
					supported_versions TEXT NOT NULL DEFAULT '[1]',
					status TEXT NOT NULL CHECK (status IN ('active', 'needs_reconnecting', 'removed')),
					status_reason TEXT CHECK (status_reason IS NULL OR status_reason IN ('key_changed', 'server_missing', 'revoked', 'user_removed')),
					observed_signing_public_key BLOB CHECK (observed_signing_public_key IS NULL OR length(observed_signing_public_key) = 32),
					observed_encryption_public_key BLOB CHECK (observed_encryption_public_key IS NULL OR length(observed_encryption_public_key) = 32),
					server_created_at INTEGER,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					CHECK (own_device_confirmed = 0 OR own_device_label IS NOT NULL),
					CHECK ((status = 'active') = (status_reason IS NULL))
				) STRICT;

				CREATE TABLE inbox_items (
					sender_device_id TEXT NOT NULL,
					item_id TEXT NOT NULL,
					kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
					thread_id TEXT,
					task_id TEXT,
					reply_to TEXT,
					delivery_class TEXT NOT NULL CHECK (delivery_class IN ('durable', 'live_only')),
					payload TEXT NOT NULL,
					created_ms INTEGER NOT NULL,
					received_at INTEGER NOT NULL,
					read_at INTEGER,
					policy_effect TEXT NOT NULL CHECK (policy_effect IN ('allow', 'ask', 'deny', 'none')),
					policy_result_check INTEGER NOT NULL DEFAULT 0 CHECK (policy_result_check IN (0, 1)),
					needs_dialog INTEGER NOT NULL CHECK (needs_dialog IN (0, 1)),
					dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1)),
					PRIMARY KEY (sender_device_id, item_id)
				) STRICT;
				CREATE INDEX inbox_items_received ON inbox_items (received_at);
				CREATE INDEX inbox_items_thread ON inbox_items (sender_device_id, thread_id, received_at);
				CREATE INDEX inbox_items_unread ON inbox_items (read_at, received_at);
				CREATE INDEX inbox_items_undispatched ON inbox_items (dispatched) WHERE dispatched = 0;

				CREATE TABLE sent_items (
					item_id TEXT PRIMARY KEY NOT NULL,
					recipient_device_id TEXT NOT NULL,
					kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
					thread_id TEXT,
					task_id TEXT,
					reply_to TEXT,
					delivery_class TEXT NOT NULL CHECK (delivery_class IN ('durable', 'live_only')),
					payload TEXT NOT NULL,
					created_ms INTEGER NOT NULL,
					status TEXT NOT NULL CHECK (status IN ('sending', 'queued', 'delivered', 'failed')),
					error_code TEXT,
					updated_at INTEGER NOT NULL
				) STRICT;
				CREATE INDEX sent_items_thread ON sent_items (recipient_device_id, thread_id, created_ms);
			`);
		},
	},
	{
		version: 5,
		name: "task log",
		up(db) {
			// Local task log, both directions (see ../tasks). One row per task:
			// direction 'out' (own task, peer = recipient) or 'in' (task from
			// the peer). `state` is the last known server state (JSON TaskState)
			// or NULL before the server confirmed the task; `status` mirrors it
			// ('pending' / 'send_failed' while unconfirmed). `outcome` is the
			// result or decline payload (JSON) received ('out') or produced
			// ('in'), kept so a lost result can be re-sent without re-running.
			// task_log_events is the history; an event with an item_id records
			// that an inbox item was applied (unique per peer and item). For an
			// 'out' row `instance_id` is the instance that sent the task (its
			// events go there first); for an 'in' row the claiming instance.
			// `pending_question_item_id` is the item id of the open question
			// (answers name it in `reply_to`). Decrypted content (`outcome`,
			// `pending_question`, event `detail`) is pruned after the result
			// retention; the rest is metadata. inbox_items_task serves the
			// engine's per-task lookups of task items in the shared inbox.
			db.exec(`
				CREATE TABLE task_log (
					direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
					peer_device_id TEXT NOT NULL,
					task_id TEXT NOT NULL,
					request_item_id TEXT,
					thread_id TEXT,
					title TEXT NOT NULL,
					delivery_class TEXT NOT NULL CHECK (delivery_class IN ('durable', 'live_only')),
					status TEXT NOT NULL CHECK (length(status) BETWEEN 1 AND 32),
					state TEXT,
					instance_id TEXT,
					lease_id TEXT,
					policy_effect TEXT CHECK (policy_effect IS NULL OR policy_effect IN ('allow', 'ask', 'deny')),
					result_check INTEGER NOT NULL DEFAULT 0 CHECK (result_check IN (0, 1)),
					pending_question TEXT,
					pending_question_item_id TEXT,
					outcome TEXT,
					outcome_item_id TEXT,
					outcome_sent TEXT CHECK (outcome_sent IS NULL OR outcome_sent IN ('sending', 'sent', 'failed')),
					error TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					final_at INTEGER,
					PRIMARY KEY (direction, peer_device_id, task_id)
				) STRICT;
				CREATE INDEX task_log_task ON task_log (task_id);
				CREATE INDEX task_log_updated ON task_log (updated_at);
				CREATE INDEX task_log_final ON task_log (final_at) WHERE final_at IS NOT NULL;

				CREATE TABLE task_log_events (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
					peer_device_id TEXT NOT NULL,
					task_id TEXT NOT NULL,
					at INTEGER NOT NULL,
					type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 32),
					item_id TEXT,
					reply_to TEXT,
					detail TEXT
				) STRICT;
				CREATE INDEX task_log_events_task ON task_log_events (direction, peer_device_id, task_id, seq);
				CREATE UNIQUE INDEX task_log_events_item ON task_log_events (peer_device_id, item_id) WHERE item_id IS NOT NULL;
				CREATE INDEX inbox_items_task ON inbox_items (kind, task_id, sender_device_id);
			`);
		},
	},
	{
		version: 6,
		name: "contact trust, metadata-only denied items, unknown send outcome",
		up(db) {
			// Contacts (see ../contacts/contacts.ts, trust rule): key_source gains
			// 'vouched' and status gains 'unverified' (reason 'not_verified').
			// Rows first seen in the server's contact list ('server') were treated
			// as trusted before; they become unverified and lose an own-device
			// label confirmed for them. An active contact is never 'server'.
			// Sent items gain status 'unknown' (a timeout: the server may hold the
			// item). Denied inbox items keep metadata only (../inbox/inbox.ts):
			// the task id stays (it is in the envelope header anyway, and lets
			// the task engine decline a denied request).
			// The local opt-in to trust control-plane vouches is meta
			// 'trust_control_plane_vouches' ('1'), absent (off) by default.
			db.exec(`
				CREATE TABLE contacts_v6 (
					device_id TEXT PRIMARY KEY NOT NULL CHECK (
						length(device_id) = 22
						AND device_id NOT GLOB '*[^A-Za-z0-9_-]*'
						AND substr(device_id, 22, 1) IN ('A', 'Q', 'g', 'w')
					),
					signing_public_key BLOB NOT NULL CHECK (length(signing_public_key) = 32),
					encryption_public_key BLOB NOT NULL CHECK (length(encryption_public_key) = 32),
					key_source TEXT NOT NULL CHECK (key_source IN ('server', 'connect', 'vouched')),
					local_name TEXT NOT NULL DEFAULT '' CHECK (length(local_name) <= 64),
					own_device_label TEXT CHECK (own_device_label IS NULL OR length(own_device_label) BETWEEN 1 AND 64),
					own_device_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (own_device_confirmed IN (0, 1)),
					server_display_name TEXT NOT NULL DEFAULT '' CHECK (length(server_display_name) <= 256),
					same_account_hint INTEGER NOT NULL DEFAULT 0 CHECK (same_account_hint IN (0, 1)),
					supported_versions TEXT NOT NULL DEFAULT '[1]',
					status TEXT NOT NULL CHECK (status IN ('active', 'unverified', 'needs_reconnecting', 'removed')),
					status_reason TEXT CHECK (status_reason IS NULL OR status_reason IN ('key_changed', 'server_missing', 'revoked', 'user_removed', 'not_verified')),
					observed_signing_public_key BLOB CHECK (observed_signing_public_key IS NULL OR length(observed_signing_public_key) = 32),
					observed_encryption_public_key BLOB CHECK (observed_encryption_public_key IS NULL OR length(observed_encryption_public_key) = 32),
					server_created_at INTEGER,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					CHECK (own_device_confirmed = 0 OR own_device_label IS NOT NULL),
					CHECK ((status = 'active') = (status_reason IS NULL)),
					CHECK (status <> 'active' OR key_source <> 'server'),
					CHECK ((status = 'unverified') = (status_reason IS 'not_verified'))
				) STRICT;

				INSERT INTO contacts_v6
				SELECT device_id, signing_public_key, encryption_public_key, key_source, local_name,
					CASE WHEN key_source = 'server' THEN NULL ELSE own_device_label END,
					CASE WHEN key_source = 'server' THEN 0 ELSE own_device_confirmed END,
					server_display_name, same_account_hint, supported_versions,
					CASE WHEN key_source = 'server' AND status <> 'removed' THEN 'unverified' ELSE status END,
					CASE WHEN key_source = 'server' AND status <> 'removed' THEN 'not_verified' ELSE status_reason END,
					CASE WHEN key_source = 'server' THEN NULL ELSE observed_signing_public_key END,
					CASE WHEN key_source = 'server' THEN NULL ELSE observed_encryption_public_key END,
					server_created_at, created_at, updated_at
				FROM contacts;
				DROP TABLE contacts;
				ALTER TABLE contacts_v6 RENAME TO contacts;
				-- Account handle attested by the server in the connect flow.
				ALTER TABLE contacts ADD COLUMN handle TEXT CHECK (handle IS NULL OR length(handle) BETWEEN 1 AND 32);
				ALTER TABLE contacts ADD COLUMN handle_host TEXT CHECK (handle_host IS NULL OR length(handle_host) BETWEEN 1 AND 261);
				ALTER TABLE contacts ADD COLUMN handle_source TEXT CHECK (handle_source IS NULL OR handle_source IN ('server-attested'));

				CREATE TABLE sent_items_v6 (
					item_id TEXT PRIMARY KEY NOT NULL,
					recipient_device_id TEXT NOT NULL,
					kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
					thread_id TEXT,
					task_id TEXT,
					reply_to TEXT,
					delivery_class TEXT NOT NULL CHECK (delivery_class IN ('durable', 'live_only')),
					payload TEXT NOT NULL,
					created_ms INTEGER NOT NULL,
					status TEXT NOT NULL CHECK (status IN ('sending', 'queued', 'delivered', 'failed', 'unknown')),
					error_code TEXT,
					updated_at INTEGER NOT NULL
				) STRICT;
				INSERT INTO sent_items_v6 SELECT * FROM sent_items;
				DROP TABLE sent_items;
				ALTER TABLE sent_items_v6 RENAME TO sent_items;
				CREATE INDEX sent_items_thread ON sent_items (recipient_device_id, thread_id, created_ms);
				CREATE INDEX sent_items_task ON sent_items (recipient_device_id, task_id) WHERE task_id IS NOT NULL;

				UPDATE inbox_items SET payload = 'null', thread_id = NULL, reply_to = NULL
					WHERE policy_effect = 'deny';
			`);
		},
	},
	{
		version: 7,
		name: "dispatch instance harness pid",
		up(db) {
			// Process id of the harness process that spawned an instance's
			// connector (e.g. Claude Code). Hooks of a session whose session id
			// changed (/clear, --continue) find the instance through it.
			db.exec(`
				ALTER TABLE dispatch_instances ADD COLUMN harness_pid INTEGER
					CHECK (harness_pid IS NULL OR (harness_pid > 0 AND harness_pid <= 2147483647));
				CREATE INDEX dispatch_instances_harness_pid ON dispatch_instances (harness_pid)
					WHERE harness_pid IS NOT NULL;
			`);
		},
	},
	{
		version: 8,
		name: "inbox content retention",
		up(db) {
			// When the decrypted content of an item was erased by the device
			// retention (null: content kept). Metadata stays.
			db.exec(`
				ALTER TABLE inbox_items ADD COLUMN content_removed_at INTEGER;
				ALTER TABLE sent_items ADD COLUMN content_removed_at INTEGER;
			`);
		},
	},
	{
		version: 9,
		name: "inbox deletion",
		up(db) {
			// Deleting inbox rows must never let SQLite reuse a rowid: the task
			// engine scans inbox_items by rowid (`rowid > cursor`), and a reused
			// rowid below a process's cursor would be skipped. The table is
			// rebuilt with an AUTOINCREMENT rowid alias (`seq`), keeping every
			// existing rowid.
			//
			// inbox_tombstones: (sender device id, item id) of deleted items. A
			// tombstone counts as stored for dedup, so a replayed envelope of a
			// deleted item is acked and dropped instead of being stored,
			// dispatched and notified again.
			db.exec(`
				CREATE TABLE inbox_items_v9 (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					sender_device_id TEXT NOT NULL,
					item_id TEXT NOT NULL,
					kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
					thread_id TEXT,
					task_id TEXT,
					reply_to TEXT,
					delivery_class TEXT NOT NULL CHECK (delivery_class IN ('durable', 'live_only')),
					payload TEXT NOT NULL,
					created_ms INTEGER NOT NULL,
					received_at INTEGER NOT NULL,
					read_at INTEGER,
					policy_effect TEXT NOT NULL CHECK (policy_effect IN ('allow', 'ask', 'deny', 'none')),
					policy_result_check INTEGER NOT NULL DEFAULT 0 CHECK (policy_result_check IN (0, 1)),
					needs_dialog INTEGER NOT NULL CHECK (needs_dialog IN (0, 1)),
					dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1)),
					content_removed_at INTEGER,
					UNIQUE (sender_device_id, item_id)
				) STRICT;
				INSERT INTO inbox_items_v9 (seq, sender_device_id, item_id, kind, thread_id, task_id, reply_to,
					delivery_class, payload, created_ms, received_at, read_at, policy_effect, policy_result_check,
					needs_dialog, dispatched, content_removed_at)
				SELECT rowid, sender_device_id, item_id, kind, thread_id, task_id, reply_to,
					delivery_class, payload, created_ms, received_at, read_at, policy_effect, policy_result_check,
					needs_dialog, dispatched, content_removed_at
				FROM inbox_items;
				DROP TABLE inbox_items;
				ALTER TABLE inbox_items_v9 RENAME TO inbox_items;
				CREATE INDEX inbox_items_received ON inbox_items (received_at);
				CREATE INDEX inbox_items_thread ON inbox_items (sender_device_id, thread_id, received_at);
				CREATE INDEX inbox_items_unread ON inbox_items (read_at, received_at);
				CREATE INDEX inbox_items_undispatched ON inbox_items (dispatched) WHERE dispatched = 0;
				CREATE INDEX inbox_items_task ON inbox_items (kind, task_id, sender_device_id);

				CREATE TABLE inbox_tombstones (
					sender_device_id TEXT NOT NULL,
					item_id TEXT NOT NULL,
					deleted_at INTEGER NOT NULL,
					PRIMARY KEY (sender_device_id, item_id)
				) STRICT;
				CREATE INDEX inbox_tombstones_deleted ON inbox_tombstones (deleted_at);
			`);
		},
	},
	{
		version: 10,
		name: "dispatch instance pause",
		up(db) {
			// When the user paused collab for this instance's session (null:
			// not paused). A paused instance takes no new items; the pause ends
			// with the instance. The device-wide pause is a dispatch setting.
			db.exec(`
				ALTER TABLE dispatch_instances ADD COLUMN paused_at INTEGER
					CHECK (paused_at IS NULL OR paused_at > 0);
			`);
		},
	},
	{
		version: 11,
		name: "receipts and signals",
		up(db) {
			// inbox_items.receipt_sent: the last receipt state this device sent
			// (or skipped) for an incoming message; a message is pending while a
			// later state is due (spec/signals.md section 3). Messages received
			// before this version get no receipts. receipt_claimed_at: the lease
			// of the process sending its receipt (Inbox.claimReceipts).
			// sent_items.receipt_state: the state the recipient reported.
			// contacts.send_receipts: per-contact override of the device setting
			// (meta key send_receipts; NULL follows it).
			db.exec(`
				ALTER TABLE inbox_items ADD COLUMN receipt_sent TEXT
					CHECK (receipt_sent IS NULL OR receipt_sent IN ('delivered', 'read'));
				ALTER TABLE inbox_items ADD COLUMN receipt_claimed_at INTEGER;
				UPDATE inbox_items SET receipt_sent = 'read' WHERE kind = 'message';
				CREATE INDEX inbox_items_receipts ON inbox_items (sender_device_id)
					WHERE kind = 'message' AND policy_effect <> 'deny'
					AND (receipt_sent IS NULL OR (receipt_sent = 'delivered' AND read_at IS NOT NULL));
				ALTER TABLE sent_items ADD COLUMN receipt_state TEXT
					CHECK (receipt_state IS NULL OR receipt_state IN ('delivered', 'read'));
				ALTER TABLE sent_items ADD COLUMN receipt_at INTEGER;
				ALTER TABLE contacts ADD COLUMN send_receipts INTEGER
					CHECK (send_receipts IS NULL OR send_receipts IN (0, 1));
			`);
		},
	},
	{
		version: 12,
		name: "sent status pushed",
		up(db) {
			// The server's answer "delivered" was renamed "pushed" (sent to a
			// connected instance), so it is not mistaken for the recipient's
			// `delivered` receipt. The CHECK keeps 'delivered' so an older
			// process still running can write it; readers treat it as 'pushed'.
			db.exec(`
				CREATE TABLE sent_items_v12 (
					item_id TEXT PRIMARY KEY NOT NULL,
					recipient_device_id TEXT NOT NULL,
					kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
					thread_id TEXT,
					task_id TEXT,
					reply_to TEXT,
					delivery_class TEXT NOT NULL CHECK (delivery_class IN ('durable', 'live_only')),
					payload TEXT NOT NULL,
					created_ms INTEGER NOT NULL,
					status TEXT NOT NULL CHECK (status IN ('sending', 'queued', 'pushed', 'delivered', 'failed', 'unknown')),
					error_code TEXT,
					updated_at INTEGER NOT NULL,
					content_removed_at INTEGER,
					receipt_state TEXT CHECK (receipt_state IS NULL OR receipt_state IN ('delivered', 'read')),
					receipt_at INTEGER
				) STRICT;
				INSERT INTO sent_items_v12 (item_id, recipient_device_id, kind, thread_id, task_id, reply_to,
					delivery_class, payload, created_ms, status, error_code, updated_at, content_removed_at,
					receipt_state, receipt_at)
				SELECT item_id, recipient_device_id, kind, thread_id, task_id, reply_to,
					delivery_class, payload, created_ms,
					CASE status WHEN 'delivered' THEN 'pushed' ELSE status END,
					error_code, updated_at, content_removed_at, receipt_state, receipt_at
				FROM sent_items;
				DROP TABLE sent_items;
				ALTER TABLE sent_items_v12 RENAME TO sent_items;
				CREATE INDEX sent_items_thread ON sent_items (recipient_device_id, thread_id, created_ms);
				CREATE INDEX sent_items_task ON sent_items (recipient_device_id, task_id) WHERE task_id IS NOT NULL;
			`);
		},
	},
	{
		version: 13,
		name: "session focus",
		up(db) {
			// dispatch_focus: what a session works on (spec/topics.md), per
			// instance; removed with the instance. window_*: the agent's rate
			// limit. exposed_at: when the session was first shown contact
			// content. A stored custom rule order gets the new `topic` rule
			// before `recent_activity` (a rule missing from it is disabled).
			db.exec(`
				CREATE TABLE dispatch_focus (
					instance_id TEXT PRIMARY KEY NOT NULL,
					focus TEXT CHECK (focus IS NULL OR length(focus) BETWEEN 1 AND 200),
					locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
					set_at INTEGER,
					set_by TEXT CHECK (set_by IS NULL OR set_by IN ('agent', 'user')),
					exposed_at INTEGER,
					window_start INTEGER,
					window_count INTEGER NOT NULL DEFAULT 0
				) STRICT;
			`);
			const row = db
				.prepare("SELECT value FROM dispatch_settings WHERE key = 'rule_order'")
				.get();
			if (!row) return;
			let order: unknown;
			try {
				order = JSON.parse(String(row.value));
			} catch {
				return;
			}
			if (!Array.isArray(order) || order.includes("topic")) return;
			const at = order.indexOf("recent_activity");
			const next = [...order];
			next.splice(at === -1 ? next.length : at, 0, "topic");
			db.prepare(
				"UPDATE dispatch_settings SET value = ? WHERE key = 'rule_order'",
			).run(JSON.stringify(next));
		},
	},
	{
		version: 14,
		name: "group chats",
		up(db) {
			// spec/groups.md, "Device state". mls_identity: this device's MLS
			// signature key, wrapped under the MLS key. groups: one row per group
			// this device is in; `state` is the encrypted MLS state and `version`
			// counts its writes; `pending_*` is a commit sent to the relay and not
			// yet answered (resent after a restart). group_invites: invitations
			// this device received; group_outgoing: invitations it sent (and the
			// key packages to add). group_events: membership notices.
			// group_requests: members' requests to add a contact (for admins).
			// inbox_items.member_device_id: the MLS sender of a group item (the
			// row's sender_device_id is then the group id, its peer).
			db.exec(`
				CREATE TABLE mls_identity (
					singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
					wrapped BLOB NOT NULL,
					created_at INTEGER NOT NULL
				) STRICT;
				CREATE TABLE groups (
					group_id TEXT PRIMARY KEY NOT NULL,
					name TEXT NOT NULL,
					status TEXT NOT NULL CHECK (status IN ('active', 'left', 'removed')),
					state BLOB NOT NULL,
					version INTEGER NOT NULL DEFAULT 0,
					epoch INTEGER NOT NULL,
					person_id TEXT NOT NULL,
					added_by TEXT NOT NULL,
					policy TEXT NOT NULL DEFAULT 'ask' CHECK (policy IN ('allow', 'ask', 'deny')),
					policy_people TEXT NOT NULL DEFAULT '[]',
					pending_commit BLOB,
					pending_group_info BLOB,
					pending_welcome BLOB,
					pending_epoch INTEGER,
					pending_ref TEXT,
					pending_at INTEGER,
					leaving INTEGER NOT NULL DEFAULT 0 CHECK (leaving IN (0, 1)),
					joined_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				) STRICT;
				CREATE TABLE group_invites (
					group_id TEXT NOT NULL,
					inviter_device TEXT NOT NULL,
					item_id TEXT NOT NULL,
					name TEXT NOT NULL,
					person_id TEXT NOT NULL,
					member_count INTEGER NOT NULL,
					member_handles TEXT NOT NULL,
					by_admin INTEGER NOT NULL CHECK (by_admin IN (0, 1)),
					status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'joined', 'expired')),
					pending_id TEXT,
					pending_state BLOB,
					received_at INTEGER NOT NULL,
					decided_at INTEGER,
					PRIMARY KEY (group_id, inviter_device)
				) STRICT;
				CREATE TABLE group_outgoing (
					group_id TEXT NOT NULL,
					invitee_device TEXT NOT NULL,
					item_id TEXT NOT NULL,
					person_id TEXT NOT NULL,
					status TEXT NOT NULL CHECK (status IN ('sent', 'answered', 'requested', 'added', 'declined')),
					key_package BLOB,
					sent_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					PRIMARY KEY (group_id, invitee_device)
				) STRICT;
				CREATE TABLE group_events (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					group_id TEXT NOT NULL,
					at INTEGER NOT NULL,
					kind TEXT NOT NULL,
					detail TEXT NOT NULL
				) STRICT;
				CREATE INDEX group_events_group ON group_events (group_id, id);
				CREATE TABLE group_requests (
					group_id TEXT NOT NULL,
					request_id TEXT NOT NULL,
					by_device TEXT NOT NULL,
					person_id TEXT NOT NULL,
					handle TEXT,
					key_package BLOB,
					status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'done')),
					at INTEGER NOT NULL,
					PRIMARY KEY (group_id, request_id)
				) STRICT;
				ALTER TABLE inbox_items ADD COLUMN member_device_id TEXT;
			`);
		},
	},
	{
		version: 15,
		name: "group follow-ups",
		up(db) {
			// groups.known_devices: every device this device saw in the group's
			// roster (JSON list); own devices in it are never invited back once
			// they left or were removed. group_reviews: devices added by one of this
			// person's devices that was removed or revoked; the user decides
			// whether to keep them (spec/groups.md, "People and their devices").
			db.exec(`
				ALTER TABLE groups ADD COLUMN known_devices TEXT NOT NULL DEFAULT '[]';
				CREATE TABLE group_reviews (
					group_id TEXT NOT NULL,
					device_id TEXT NOT NULL,
					removed_adder TEXT NOT NULL,
					status TEXT NOT NULL CHECK (status IN ('pending', 'kept', 'removed', 'gone')),
					at INTEGER NOT NULL,
					PRIMARY KEY (group_id, device_id)
				) STRICT;
			`);
		},
	},
];

export const SCHEMA_VERSION_KEY = "schema_version";

export function latestVersion(
	migrations: readonly Migration[] = MIGRATIONS,
): number {
	return migrations.length === 0
		? 0
		: (migrations[migrations.length - 1]?.version ?? 0);
}

export function assertMigrationOrder(migrations: readonly Migration[]): void {
	migrations.forEach((m, i) => {
		if (m.version !== i + 1) {
			throw new Error(
				`migration ${m.name} has version ${m.version}, expected ${i + 1}`,
			);
		}
	});
}

/** Reads the schema version; 0 for an empty database. */
export function readSchemaVersion(db: Db): number {
	const table = db
		.prepare(
			"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
		)
		.get();
	if (!table) return 0;
	const row = db
		.prepare("SELECT value FROM meta WHERE key = ?")
		.get(SCHEMA_VERSION_KEY);
	if (!row) return 0;
	const value = row.value;
	if (typeof value !== "string" || !/^[0-9]{1,9}$/.test(value)) {
		throw new StoreError("schema_invalid");
	}
	return Number(value);
}

function assertNotNewer(found: number, known: number): void {
	if (found > known) {
		throw new StoreError(
			"store_newer_than_client",
			`store schema ${found}, this client knows ${known}`,
		);
	}
}

/**
 * Brings the database up to the latest known version. Runs inside one
 * IMMEDIATE transaction, so concurrent processes never migrate twice: the
 * loser waits for the lock, re-reads the version and finds nothing to do.
 * Returns the schema version afterwards.
 */
export function migrate(
	db: Db,
	migrations: readonly Migration[] = MIGRATIONS,
): number {
	assertMigrationOrder(migrations);
	const known = latestVersion(migrations);
	// Cheap check without the write lock for the common case.
	const before = readSchemaVersion(db);
	assertNotNewer(before, known);
	if (before === known) return known;

	return db.transaction((tx) => {
		const current = readSchemaVersion(tx);
		assertNotNewer(current, known);
		for (const m of migrations) {
			if (m.version <= current) continue;
			m.up(tx);
			tx.prepare(
				"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
			).run(SCHEMA_VERSION_KEY, String(m.version));
		}
		return known;
	});
}
