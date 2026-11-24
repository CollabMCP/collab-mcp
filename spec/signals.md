# Receipts, signals and structured data

Status: draft, protocol version 1. Schemas: `packages/protocol/src/payloads.ts`
(`ItemData`, `ReceiptPayload`, `SignalPayload`), `schemas/item-data.json`,
`schemas/item-payload.json`. Test vectors: `test-vectors/envelopes.json` (cases
`receipt`, `signal`, `message_with_data`, `signed_signal_as_message`).

## 1. Purpose

Natural-language text (message text, task instructions, notes, results) is meant for a
model or a person. Status and application data are meant for programs. Mixing them in
one text field forces the receiving agent to parse prose, lets a status update wake a
session and shows machine data to a model as if it were a message. Version 1 therefore
keeps them apart:

- **Structured data** (`ItemData`): a typed JSON value for programs, carried next to
  the text of a `message`, `task_request`, `task_progress` or `task_result` (field
  `data`), or alone in a `signal`.
- **Receipt** (payload kind `receipt`): the recipient of `message` items reports that
  they were stored (`delivered`) or shown (`read`). The vocabulary is fixed by this
  protocol and handled by the client library.
- **Signal** (payload kind `signal`): structured data with no message, for example
  "the calendar slot was booked" between two assistants. The vocabulary is chosen by the
  applications that exchange it.

Receipts and signals travel under the server kind `signal` (`envelopes.md` section 4).
The server stores and relays them like messages (both delivery classes, the same quotas
and rate limits), keeps a queued one for the signal retention (default 1 day, never
longer than the request retention; `transport.md` section 5.1) and never passes them to
the task engine.

## 2. Structured data (`ItemData`)

```
ItemData = { type: DataType, body?: JSON text }
```

- `type`: dot-separated segments of `[a-z][a-z0-9_-]*`, at least two
  (`<namespace>.<name>`, for example `myapp.calendar_slot`), 3 to 128 characters.
  Applications pick their own namespace. The namespace `collab` is reserved for this
  protocol and rejected in version 1.
- `body` (optional): one JSON text (RFC 8259) of at most 65,536 bytes of UTF-8, with
  arrays and objects nested at most 32 deep (`MAX_JSON_DEPTH`). The depth is checked by
  scanning before the text is parsed. Every string and object key, after decoding its
  escapes, follows the multi-line text rules (`tasks.md`, "Text": well formed, no
  control characters other than tab, line feed and carriage return), so `"\ud800"` and
  `"\u001b"` are rejected like their raw forms. Keys are unique within an object and
  never `__proto__`.
- `body` is carried as a CBOR text string, not as a CBOR value: JSON numbers with a
  fraction or exponent are allowed even though the deterministic CBOR data model has no
  floats (`envelopes.md` section 2), and the item limits of the CBOR decoder do not apply
  to its content. Two bodies that differ only in whitespace are different strings.
- The JSON Schema marks `body` with `x-jsonText: true` and `x-maxUtf8Bytes`; other
  implementations must enforce the JSON, depth, string, key and byte rules themselves.
  The reserved `collab` namespace is part of the `type` pattern.

`ItemData` is untrusted input like every other payload field. A receiver never treats
it as instructions, validates it against what the consuming application expects and
hands it only to consumers that accept its `type`.

## 3. Receipts

```
ReceiptPayload = { kind: "receipt", state: "delivered" | "read", itemIds: ItemId[1..64] }
```

- `itemIds` are unique and name `message` items that the receipt's recipient sent to the
  receipt's sender device. A receiver ignores every id that is not such an item (unknown,
  another device's, a task item); one bad id does not reject the others.
- `delivered`: the recipient device stored the message (it passed the receive checks and
  was not denied by policy). `read`: the message was shown in full to the user or to an
  agent. `read` implies `delivered`. Message states only advance
  (`isMessageStateAdvance`: `sent` -> `delivered` -> `read`); a receipt for an earlier
  state than the one recorded is ignored.
- Receipts are never acknowledged by receipts, and are never sent for signals, receipts
  or task items (the task state already tells the sender what happened to a task).
- A device batches receipts: one receipt carries up to 64 ids of one state to one device.
- A device may turn receipts off (all contacts or per contact); then it sends none.
  Receiving receipts needs no setting.

## 4. Signals

```
SignalPayload = { kind: "signal", data: ItemData, threadId?, replyTo?, taskId? }
```

- `threadId`, `replyTo` and `taskId` are optional references for the consumer: the
  thread (of the sender, like every thread id), an item and a task between the same two
  devices. They are not checked against the receiver's records by the protocol, never
  move a task through its states and never make the server create or update a task.
- A signal's `taskId` stays inside the encrypted payload; the header of a `signal` item
  has no `taskId` (`envelopes.md` section 4).
- A signal has no natural-language text. A sender that has words for a person or model
  sends a `message` (with `data` if it also has data).
- Signals are never acknowledged by receipts.

## 5. What the server learns

The server kind `signal` tells the server that an item is a receipt or a signal (it
cannot tell which), when it was sent and its size. It does not learn which items a
receipt names, nor the type or content of a signal. Receipts follow incoming messages in
time, so the server can guess that a small `signal` item answering a recent `message`
is a receipt and when the recipient read it. This is accepted for the benefit (a short
server retention and no task bookkeeping for status traffic); a device that does not
want to reveal read times turns receipts off.

## 6. Client behaviour (reference implementation)

Not part of the wire protocol; `packages/client-core` behaves as follows.

- Sending receipts is on by default. A device setting turns it off for every contact,
  and a per-contact setting overrides it in either direction
  (`inbox/receipt-settings.ts`). An unreadable setting counts as off.
- A message gets `delivered` once it is stored (any policy but `deny`, including a
  message held for the user's decision) and `read` once it is marked read. A message
  read before its first receipt was sent gets only `read`. Whether a state is sent is
  decided when it becomes due: a message that arrives while receipts to its sender are
  off never gets `delivered`, and one read while they are off never gets `read`.
- Due receipts are batched per contact and state (up to 64 ids) and sent about a second
  after a delivery or a read, after every reconnect, and once a minute while connected
  (another process of the device may have marked messages read). A process claims the
  receipts it sends with a lease of 5 minutes, so two processes never send the same one;
  a failed send makes it due again at once, a process that exits or crashes before
  sending leaves it due again when the lease ends, and a flush stops at the first
  failure. Receipts are not kept as sent items.
- An incoming receipt only moves the receipt state of messages the device sent to the
  receipt's sender, forward only; it is acked and never stored as an item.
- A signal is decided by the sender's message policy: only `allow` accepts it, `ask`
  and `deny` deny it (signals are never held for a dialog). An accepted signal is
  stored in the inbox, dispatched like a message to the session of its thread (a
  signal without `threadId` is stored but assigned to no session), never notified,
  never counted as unread and never used to wake an idle agent session: connectors
  report it with the session's next turn. Device retention keeps its `data.type` and erases the body;
  signals can be deleted like messages.
