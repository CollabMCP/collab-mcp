# inbox

The device inbox (`inbox.ts`) and the handling of one `deliver` frame (`receive.ts`).
Shared by every process of the device through the device store.

- Items are unique by (sender device id, item id); threads are (peer device id, thread
  id). Concurrent processes store an item once (`INSERT OR IGNORE`); only the inserting
  process dispatches and notifies.
- Only trusted contacts are opened (see `../contacts/contacts.ts`, trust rule). Items of
  unverified, removed and needs-reconnecting senders are acked and dropped unopened (only
  the `dropped` outcome remains as a note), so they cannot hold the server's delivery
  window. Unknown senders are dropped without an ack; the session syncs its contacts.
  `session.removeContact` also removes the contact on the server (a block).
- `message` and `task_request` are decided by the policy engine. Other kinds are
  accepted only when they refer to a task this device has with the same contact
  (`referencesOwnTask`); otherwise they count as denied.
- Denied items are acked and stored as metadata only (sender, item id, kind, times, the
  deny); the decrypted payload is never stored. `get`, `list`, `unreadCount`, `thread`,
  `threads` and `undispatched` never return them; `denied()` is the audit view.

## Receipts and signals

- `receipt` items are never stored: `applyReceipt` moves the `receipt_state` of messages
  this device sent to the receipt's sender forward (`sent_items`), and the item is acked.
- Incoming messages track the last receipt sent in `inbox_items.receipt_sent`;
  `claimReceipts` claims the due ones with a lease (`receipt_claimed_at`, 5 minutes) in
  one transaction, so two processes never send the same receipt; `completeReceipts`
  records a sent one and `releaseReceipts` gives a claim back after a failed send. A
  claim left by a process that exited is due again when its lease ends.
  The session sends them (`flushReceipts`); `receipt-settings.ts` holds the device
  setting (on by default) and the per-contact override.
- `signal` items follow the message policy but only `allow` accepts them; they are
  stored, dispatched like messages, never notified and never counted as unread.
  See `spec/signals.md` section 6.

## Retention

`pruneContent(cutoff)` (run by the task engine with its prune timer, default 30 days,
`COLLAB_RETENTION_DAYS`) erases the decrypted content of incoming items received and
sent items created before the cutoff: the payload keeps its kind, ids and structure
with empty text fields (`erasedPayload`), `content_removed_at` is set, and a held
message stops being held. The rows themselves stay, so dedup (`has`) and acks keep
working and a replayed envelope is still a duplicate. The store runs with SQLite
`secure_delete`; after an erase (and after hiding a held message) the WAL is
checkpointed (`checkpointErased`), so the old text does not stay in the file.

## Deletion and tombstones

`deleteItems(items)` and `deleteThread(ref)` delete `message` items: incoming rows of
any policy effect, and in a thread also sent rows (except those still `sending`, whose
row a retry reuses). Task items are never deleted: the task engine and the reply check
of the receive path (`referencesOwnTask`) rely on them; their content goes with
retention. Deleted content is overwritten in the file (secure_delete, WAL checkpoint).
The dispatch record of a deleted item is closed (`done`) in the same transaction, so no
instance keeps it as pending and the dispatch retention removes it. A held `ask`
message deleted while its dialog is open is simply gone: the late decision finds
nothing (`recordContentDecision` returns false).

Every deleted incoming row leaves a tombstone (sender device id, item id, deleted ms)
in the same transaction. `has` and `insert` treat a tombstone as a stored item, so a
replayed envelope of a deleted item is a duplicate (acked, not stored, dispatched or
notified), in every process and also in the replay fallback of `receive.ts`. The
insert checks the tombstone in the same statement, so a delete racing a delivery in
another process cannot bring the item back.

Tombstones are kept for `TOMBSTONE_RETENTION_MS` (180 days, several times the
reference server's 30-day maximum queue retention) and pruned by the task engine's
prune timer and by every delete. The receiver rejects (without ack) envelopes created
more than `MAX_ITEM_AGE_MS` (150 days) ago, so a replay that outlives its tombstone
fails closed instead of bringing a deleted item back.

`inbox_items` has an AUTOINCREMENT rowid (store version 9): the task engine scans new
items by rowid, and a reused rowid of a deleted newest row would be skipped.
