# Device store

One SQLite database per device (`device.db` in the data dir), shared by every
process of the device (all agent sessions, hooks, the CLI). No background process.

## Data directory

Resolved by `resolveDataDir` (precedence: explicit option, `COLLAB_DATA_DIR`, OS
default):

- Linux and WSL: `$XDG_DATA_HOME/collaboratormcp` or `~/.local/share/collaboratormcp`
- macOS: `~/Library/Application Support/collaboratormcp`
- Windows: `%APPDATA%\collaboratormcp`

`ensureDataDir` checks the location before anything is written (fail closed,
StoreError `data_dir_invalid`):

- The parent path is resolved once with `realpath`; the store uses that real
  path for every later operation (`store.dataDir`). The data dir itself must
  not be a symlink.
- POSIX: the data dir must belong to the current user. Every parent up to the
  home dir (or up to `/` for a dir outside home) must be owned by us or root
  and not group/other-writable unless sticky (like `/tmp`), so no other user
  can swap entries on the path.
- A new dir is created 0700. An existing dir with group/other access is
  tightened to 0700 only when it passed these checks and is not
  group/other-writable (a writable one is refused); the new mode is verified.
- `device.db`, `-wal` and `-shm` must be regular files (no symlinks) owned by
  us. `device.db` is pre-created 0600 (O_EXCL, no symlink follow), so SQLite
  gives `-wal`/`-shm` the same mode; existing looser files are tightened and
  re-checked, before and after SQLite opens them. These checks use the path,
  not a separate file descriptor: closing an extra descriptor would drop the
  POSIX locks SQLite holds on the file (this crashed a Bun process sharing
  the store with a Node process).
- On filesystems where chmod has no effect (e.g. `/mnt/c` on WSL without the
  `metadata` mount option) or with a loose parent, the store refuses to open.
  `COLLAB_ALLOW_INSECURE_DIR=1` turns these permission problems (not symlinks
  or foreign owners) into warnings in `store.warnings` and `storeStatus`.

Files in the data dir:

- `device.db`, `device.db-wal`, `device.db-shm`: the store.
- `wrapping-<keyRef>.key`: the 32-byte wrapping key (raw bytes, 0600) when no OS
  keychain is used. `<keyRef>` is the device row's random key reference.
- `wrapping-<keyRef>.key.dpapi` (Windows): the wrapping key protected with DPAPI
  (CurrentUser scope). Only the same Windows user on the same machine can
  unprotect it.

## Drivers

`openDb` picks `bun:sqlite` under Bun (`driver-bun.ts`, loaded by dynamic import;
the only Bun import in client-core source) and `node:sqlite` under Node
(`driver-node.ts`). Both are built in, so there are no native addons. Use only
positional `?` parameters; `get` returns `undefined` for no row; blobs come back
as `Uint8Array`.

Every connection sets `busy_timeout`, `journal_mode = WAL`, `foreign_keys = ON`
and `synchronous = NORMAL`. Writes that must not race across processes use
`db.transaction`, which takes the write lock up front (`BEGIN IMMEDIATE`) and
rolls back when the callback or the COMMIT throws. Transactions are synchronous
only: there is no async variant, because any other code of the process using
the shared connection during an await would silently become part of (and roll
back with) the transaction. Do slow work (keychain, network) before or after.

## Schema versions and migrations

- The version lives in `meta` under `schema_version`.
- `MIGRATIONS` in `migrations.ts` is an ordered, append-only list. Versions are
  consecutive integers starting at 1.
- On open, pending migrations run inside one `BEGIN IMMEDIATE` transaction; the
  version is re-read after the lock is taken, so concurrent processes never
  migrate twice.
- A store with a version newer than the code knows is refused with
  `StoreError("store_newer_than_client")` ("please restart this session").
- Long-running processes (MCP server, connector) must notice a newer layout
  too. `store.db.transaction` re-checks the version under the write lock before
  its callback runs, and `openDevice` and the notification claim check it as
  well. Any other batch of store operations (a hook invocation, a reconnect,
  handling an inbound message) starts with `store.assertCurrent()`: two
  indexed reads, cheap enough to call every time.

### Adding a migration

1. Append `{ version: <last + 1>, name, up(db) { ... } }` to `MIGRATIONS`. Never
   edit, reorder or renumber a migration that has been released.
2. Keep the layout backward compatible: older processes may still be running
   against the new layout until they restart. Add tables, columns (nullable or
   with a default) and indexes; do not drop, rename or change the meaning of
   existing ones.
3. `up` runs inside the migration transaction: do not begin or commit
   transactions in it, and keep it synchronous.
4. Put the tables of a feature in that feature's migration (later work packages
   add contacts, inbox, tasks, policies, instances, threads and assignments).
5. Add a test that opens a store at the previous version and migrates it.

## Tables (version 1)

| table                | purpose                                                                                                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `meta`               | key/value; `schema_version`                                                                                                                                                                                              |
| `device`             | single row: device id, signing and encryption public keys, wrapped private keys, key storage kind (`keychain` or `file`), key reference (32 hex), key fallback reason (why the key is in a file, nullable), created (ms) |
| `account`            | single row: server URL, account id, login token, token expiry (ms), updated (ms)                                                                                                                                         |
| `notifications_sent` | notification ids already shown on this device (per-device dedup), created (ms)                                                                                                                                           |

## Tables (version 2)

| table          | purpose                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `policy_rules` | policy rules (see `../policy`): scope kind/value, action, effect, result check, created (ms), created by; STRICT; seeded with defaults. Also adds `meta.policy_revision` |

## Tables (version 3)

Dispatcher tables (see `../dispatch/README.md`): `dispatch_settings`,
`dispatch_instances`, `dispatch_items`, `dispatch_thread_history`,
`dispatch_pins`, `dispatch_events`.

## Tables (version 4)

| table         | purpose                                                                                                                                                                                                                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account`     | new columns: refresh token, OAuth client id, issuer, authorization and token endpoints, token obtained (ms), `login_required`, refresh lease (owner, until ms), device registered (ms). The row may exist with empty account id and token when only the server URL is configured (see `../auth`)                                                                 |
| `contacts`    | peer devices (see `../contacts`): device id, pinned signing and encryption keys, key source (`server` or `connect`), local name, own-device label and user-confirmed flag, server display name, same-account hint, supported versions, status (`active`, `needs_reconnecting`, `removed`) and reason, keys the server reported when they differed, times; STRICT |
| `inbox_items` | decrypted incoming items, primary key (sender device id, item id): payload kind, thread, task and reply-to ids, delivery class, payload (JSON), sender's created ms, received ms, read ms (shared read state), policy effect at arrival, policy result check, needs-dialog flag, dispatched flag; threads are (peer device, thread id); STRICT                   |
| `sent_items`  | items this device sent (thread view): item id, recipient, kind, thread/task/reply-to ids, delivery class, payload (JSON), created ms, status (`sending`, `queued`, `pushed`, `failed`, `unknown`; a legacy `delivered` reads as `pushed`), error code and the receipt state the recipient reported; STRICT                                                       |

## Version 6 (version 5 is the task log, see ../tasks)

- `contacts` is rebuilt: key source `server` (keys only from the server's contact
  list, never trusted), `connect` (PAKE) or `vouched` (control-plane vouch accepted
  because the device opted in locally); status gains `unverified` (reason
  `not_verified`). Existing `server` rows become unverified and lose an own-device
  label. An active contact is never `server` (CHECK). New columns `handle`,
  `handle_host`, `handle_source` (`server-attested`): the account handle the server
  reported in the connect flow (not verified by the code), shown as `handle@host`.
- `meta` key `report_style` (`direct` or `interpreted`, absent = `direct`; no
  migration): how agents pass incoming messages on to the user
  (`../inbox/report-style.ts`). Set by the user only.
- `meta` key `trust_control_plane_vouches` (`1` = on, absent = off): the local opt-in to
  trust control-plane vouches. Set only by the user or the installer, never from the
  server.
- `sent_items` is rebuilt with status `unknown` (a timeout: the server may hold it) and
  an index on (recipient, task id).
- `inbox_items`: denied items keep metadata only (payload `null`; no thread or
  reply-to id is kept, but the task id stays); existing denied rows are scrubbed.

`meta` key `idempotency_secret` (no migration; created on first use by
`idempotencySecret`, `../session/idempotency.ts`): 32 random bytes, base64url. Item and
task ids derived from an idempotency key are an HMAC under it, so the server and the
recipient cannot test guesses of a key. It never leaves the device.

## Version 9 (versions 7 and 8: harness pid, content retention)

- `inbox_items` is rebuilt with an AUTOINCREMENT rowid alias `seq` (every existing
  rowid kept) and a unique (sender device id, item id). Inbox rows can be deleted now,
  and the task engine scans the table by rowid, so a rowid must never be reused.
- `inbox_tombstones`: (sender device id, item id, deleted ms) of deleted inbox items;
  dedup counts them as stored (see `../inbox`). Pruned after
  `TOMBSTONE_RETENTION_MS` (180 days); STRICT.

## Device identity

`openDevice(store, keystore)` returns the device identity. On first use it
creates the keys, a fresh wrapping key and a random key reference (16 bytes,
hex). The wrapping key is stored under that reference first, with no lock held
(the keychain may take seconds and retries transient failures). Then a short
synchronous IMMEDIATE transaction re-checks for a device row and inserts one.
Processes racing on a new store end with exactly one device; a loser discards
its own key (under its own reference, so it never touches the winner's) and
unwraps the winner's keys. Only wrapped keys are stored; the wrapping key lives
in the OS keychain or the owner-only file (see `../keystore`).

The key is found by the reference on the row, never by the data-dir path, so
every process reaching the same `device.db` (through any path spelling) finds
it. When the key went to the file instead of the keychain, the reason is
stored on the row and shown as a warning by `storeStatus`.

`readDevice` returns public data only and checks the device id against the
signing key. The encryption public key is only proven to belong to the device
by `openDevice`, which unwraps the private keys and compares.
