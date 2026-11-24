# Protocol versioning

Status: draft, protocol version 1.

The protocol version is a positive integer (`PROTOCOL_VERSION` in
`packages/protocol/src/version.ts`). It identifies one frozen set of schemas: the item
payloads, the envelope header, the task state and event shapes, and every other schema
exported to `schemas/`. The JSON Schema files carry the version in their `$id`
(`urn:collab-mcp:schema:v1:<name>`).

## Strict, frozen schemas

- All object schemas are strict: unknown fields are rejected, not ignored. This is the
  fail-closed default for untrusted input.
- Because of that, every schema is frozen per protocol version. Any change, including a
  purely additive one such as a new optional field, a new payload kind or a new enum
  value, requires a new protocol version. A changed schema is never edited in place: the
  new version gets its own schema next to the old one.
- Removing a field or tightening a bound is also a new version, and the old version's
  schema stays as it was.
- Exception while the specification is a draft (`README.md`): version 1 is amended in
  place, and devices of different draft builds may not understand each other. The
  freeze applies from the first release on.
- Reserved payload kinds (`RESERVED_PAYLOAD_KINDS`, currently `file_transfer`) are
  rejected by the version 1 payload union and may only be defined by a later version.

## Decoding stored items

Durable items and results are stored encrypted on the server and may be read long after
they were sent. The envelope header carries the protocol version the payload was encoded
with, and the receiver decodes with the schema of that version.

- A receiver keeps a decoder for every version it may still find in stored items: each
  version it has stopped sending stays decodable for at least the maximum retention
  period of any stored item, 30 days (`MAX_RETENTION_MS`).
- An item whose version the receiver cannot decode is rejected with
  `unsupported_version`; it is never parsed with another version's schema.
- The versions a receiver can decode and the versions it sends and advertises are two
  separate lists. `SUPPORTED_PROTOCOL_VERSIONS` (advertised in `VersionHello` and the
  device directory) only says what an endpoint can send and wants to receive from now on;
  decodability is decided by the decoders it still has (`DECODABLE_ENVELOPE_VERSIONS` in
  `envelope.ts`), which is a superset. Removing a version from the supported list must
  not make stored items of that version undecodable before the retention period ends.

## Choosing the version to send

End-to-end encrypted items are encoded by the sender, often while the recipient is
offline, so the sender must know which versions the recipient can read.

- Client and server: the client lists its supported versions in the `hello` frame, the
  server picks the highest version both support (`negotiateVersion`) and answers it in
  `welcome` (`transport.md` section 3). The `VersionHello` schema describes the
  `versions` list.
- Device to device: every device advertises its supported versions
  (`SupportedProtocolVersions`) in the device directory. A sender encodes each item for
  the highest version supported by both itself and the recipient device
  (`negotiateVersion` again). If there is none, the sender does not send and reports
  `unsupported_version`.
- A device keeps sending every version that a contact device may still need: it drops
  support for sending an old version only when no contact device it talks to is limited
  to it.
