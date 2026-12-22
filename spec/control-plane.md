# Control plane contract

Status: draft, contract version 1.

The relay server (data plane) moves encrypted messages and enforces rules. A control
plane owns accounts, login and entitlements. The server ships with a minimal built-in
control plane; other control planes (for example a hosted one) implement the same contract
over the network. Neither side edits the other's data; they talk only through the four
channels below. Neither side ever sees message content.

| Channel             | Direction                         | Transport                        |
| ------------------- | --------------------------------- | -------------------------------- |
| 1. Login and tokens | control plane -> client -> server | OAuth 2.0 + JWT access tokens    |
| 2. Decision hooks   | server -> control plane           | signed HTTPS POST, synchronous   |
| 3. Admin API        | control plane -> server           | HTTPS, bearer key                |
| 4. Events           | server -> control plane           | signed HTTPS POST from an outbox |

Conventions: JSON bodies are UTF-8. Timestamps in JSON bodies are integer milliseconds
since the Unix epoch unless stated otherwise (JWT claims use seconds, as JWT requires).
Account ids match `[A-Za-z0-9._:-]{1,128}`; device ids are 22-character base64url
strings (see `crypto.md`). Every field marked "version" is the contract version (1).
A breaking change to any message below requires a new contract version.

Conformance: the server repository's contract test suite checks a control plane (with
the relay it is configured on) against this contract over the network.

## 1. Discovery

`GET /.well-known/collab-server` on the relay server (no auth, cacheable 5 minutes):

```json
{
	"protocolVersions": [1],
	"controlPlaneMode": "builtin",
	"issuer": "https://relay.example.org",
	"authorizationEndpoint": "https://relay.example.org/auth/authorize",
	"tokenEndpoint": "https://relay.example.org/auth/token",
	"revocationEndpoint": "https://relay.example.org/auth/revoke",
	"jwksUri": "https://relay.example.org/.well-known/jwks.json"
}
```

- `controlPlaneMode`: `builtin` or `external`. Clients must not depend on it; it is
  informational.
- `authorizationEndpoint` and `tokenEndpoint` are where clients log in (channel 1).
  With an external control plane they point to that control plane.
- `revocationEndpoint` (optional): token revocation (RFC 7009) for logout. Always
  present with the built-in control plane; with an external one only if configured
  (`COLLAB_CP_REVOCATION_URL`). Clients must tolerate its absence.
- `issuer` and `jwksUri` identify the token issuer the server trusts.

## 2. Login (OAuth 2.0 authorization code with PKCE)

Every control plane implements an authorization endpoint and a token endpoint following
OAuth 2.0 (RFC 6749) for native apps (RFC 8252) with PKCE (RFC 7636). Clients are public
clients (no client secret).

### Authorization request

The client starts a loopback HTTP listener and opens the browser at:

```
GET <authorizationEndpoint>?response_type=code
    &client_id=<client id>
    &redirect_uri=http://127.0.0.1:<port>/callback
    &code_challenge=<BASE64URL(SHA256(code_verifier))>
    &code_challenge_method=S256
    &state=<random>
    [&device_id=<device id>]
```

- `client_id`: `[A-Za-z0-9._:-]{1,64}`, identifies the client software (e.g.
  `collab-cli`). It is bound to the code and to the refresh tokens.
- `redirect_uri`: exactly `http://127.0.0.1:<port>/callback` or
  `http://[::1]:<port>/callback`, any explicit port, in canonical form (no query, no
  fragment, no userinfo). Other redirect URIs are rejected; the server never redirects
  to an invalid URI and shows an error page instead.
- `code_challenge_method` must be `S256`; `plain` is rejected. The challenge is 43
  base64url characters.
- `state`: optional, printable ASCII, at most 512 characters, returned unchanged.
  Clients must send and check it.
- `device_id`: optional, the id of the device that logs in (22-character base64url,
  `crypto.md` section 2). Clients that have their device key before the login should
  send it. A control plane may use it to tell the user which device asks for access
  and to bind its consent to that device (for example, `canRegisterDevice` then
  allows only devices the user consented to). It is a hint from the client, not
  proof of possession: the device proves its key at registration (`transport.md`
  section 6.1). Control planes that do not use it ignore it, like any unknown
  parameter (the built-in control plane does); a control plane that uses it rejects
  a malformed value as `invalid_request`.

After a successful login the browser is redirected (303) to
`<redirect_uri>?code=<code>&state=<state>&iss=<issuer>`. Clients should check `iss`
(RFC 9207) against the discovery `issuer`.

The authorization code is single use, valid 60 seconds, and bound to the client id, the
redirect URI and the PKCE challenge.

### Token request

`POST <tokenEndpoint>`, `Content-Type: application/x-www-form-urlencoded`:

| Grant                | Fields                                                             |
| -------------------- | ------------------------------------------------------------------ |
| `authorization_code` | `grant_type`, `client_id`, `code`, `redirect_uri`, `code_verifier` |
| `refresh_token`      | `grant_type`, `client_id`, `refresh_token`                         |

Success (200, `Cache-Control: no-store`):

```json
{
	"access_token": "<JWT>",
	"token_type": "Bearer",
	"expires_in": 900,
	"refresh_token": "<opaque>"
}
```

Errors (400) follow RFC 6749 section 5.2: `{ "error": "invalid_request" |
"invalid_grant" | "unsupported_grant_type" | "invalid_client", "error_description"? }`.

Rules (mandatory for every control plane):

- A code is consumed by its first exchange attempt, successful or not (wrong verifier,
  wrong redirect URI, wrong client id, expired). A second exchange of the same code is
  `invalid_grant` and revokes the refresh tokens issued by the first exchange. (The
  built-in control plane forgets used codes once they expire, so a replay later than
  60 seconds after issue is just an unknown code: `invalid_grant` without revocation.)
- Refresh tokens rotate: every successful refresh returns a new refresh token and
  invalidates the old one. The tokens descending from one login form a family. Reuse
  of an already rotated refresh token is treated as theft: the whole family is revoked
  and the request fails with `invalid_grant`.
- Grace period for concurrent refreshes: presenting the immediately previous refresh
  token again within 30 seconds of its rotation, with the same `client_id`, while its
  successor has not been used yet, returns the same response (the same access token
  and the same new refresh token, `expires_in` counted down) instead of counting as
  reuse. Outside these conditions reuse detection applies. The built-in control plane
  keeps the successor response for the grace period only, encrypted under a key
  derived from the previous refresh token (which it does not store).
- Refresh fails for suspended or deleted accounts and for a different `client_id`.
- A refresh token family has an absolute lifetime counted from the login (built-in:
  90 days, `COLLAB_REFRESH_FAMILY_TTL_SECONDS`); after it the user logs in again.
- Refresh tokens of the built-in control plane are 256-bit random values, valid 30 days
  from their issue (each rotation restarts the 30 days, capped by the family
  lifetime); a password change, a suspension and a revocation revoke them.

Client rules (mandatory for every client):

- All processes of one device share its login (one token store). Clients MUST
  serialize refreshes across these processes: take an exclusive lock on the device
  store (for example `BEGIN IMMEDIATE` in SQLite), re-read the stored tokens after
  acquiring it, and refresh only if the stored refresh token is still the one that was
  about to be used; otherwise use the tokens another process stored. The server grace
  period only covers races that slip through (crash between refresh and store, clock
  effects); it is not a substitute for the lock.

### Token revocation (logout)

`POST <revocationEndpoint>` (RFC 7009), `Content-Type:
application/x-www-form-urlencoded`, fields `token` (a refresh token), `client_id`,
optional `token_type_hint`. The control plane revokes the token's whole family. The
answer is 200 with an empty body, also for unknown, already revoked or foreign-format
tokens (access tokens cannot be revoked; they expire). A token issued to another
`client_id` is refused with 400 `invalid_client`; a missing `token` or `client_id` is
400 `invalid_request`. Responses carry `Cache-Control: no-store`.

## 3. Access tokens

JWS compact serialization (RFC 9068 style). Algorithms:

- Built-in issuer: EdDSA over Ed25519 only (`alg` `EdDSA`; the fully specified
  `Ed25519` is accepted too).
- External issuer: `EdDSA`/`Ed25519`, `ES256` or `RS256` (RSA keys of at least 2048
  bits), so a hosted control plane can use common identity provider signing keys.
  `none` and HMAC algorithms are never accepted.

Header: `alg`; `kid` (required when the issuer publishes more than one key); `typ`
MUST be `at+jwt` (compared case-insensitively, `application/` prefix allowed). With an
external control plane the server can be configured to also accept `typ` `JWT`
(`COLLAB_CP_ACCEPT_JWT_TYP=1`) for issuers that cannot set it; tokens without `typ`
are always rejected. Claims:

| Claim    | Type   | Meaning                                                                             |
| -------- | ------ | ----------------------------------------------------------------------------------- |
| `iss`    | string | issuer; must equal the issuer configured on the server                              |
| `aud`    | string | must equal the server's audience (`COLLAB_TOKEN_AUDIENCE`, default `collab-server`) |
| `sub`    | string | account id                                                                          |
| `handle` | string | account handle: `[a-z0-9._-]{1,32}`, unique per control plane, stable (see below)   |
| `iat`    | number | issued at (seconds); must not be later than now + 60 s                              |
| `exp`    | number | expiry (seconds); `exp - iat` must be > 0 and <= 86400                              |
| `jti`    | string | unique token id, 1-128 characters                                                   |
| `ent`    | object | entitlements (first four fields required, `null` = unlimited)                       |
| `grp`    | object | optional: group limits outside `ent` (below)                                        |

An issuer trusted by several relays (staging and production, two regions) gives each
relay its own audience so a token for one relay is not accepted by another.

Entitlements (`ent`):

| Field                         | Type           | Meaning                                                                                                |
| ----------------------------- | -------------- | ------------------------------------------------------------------------------------------------------ |
| `maxDevices`                  | int >= 0, null | non-revoked devices per account                                                                        |
| `maxMessageBytes`             | int >= 1, null | max encrypted envelope size (also capped by server config)                                             |
| `rateLimitPerMinute`          | int >= 0, null | sent items per minute per account (all devices together)                                               |
| `retentionDays`               | int >= 1, null | max queue retention (also capped by server config)                                                     |
| `maxQueuedBytes`              | int >= 0, null | optional: queue quota per device (absent: 256 MiB)                                                     |
| `maxAccountQueuedBytes`       | int >= 0, null | optional: queue quota for all devices of the account together (absent: 1 GiB)                          |
| `rateLimitPerDevicePerMinute` | int >= 0, null | optional: sent items per minute per device, besides `rateLimitPerMinute` (absent: no per-device limit) |
| `maxCreatedGroups`            | int >= 0, null | optional: groups the account may own (`groups.md`; absent: unlimited, 0: cannot create)                |
| `maxGroups`                   | int >= 0, null | optional: groups the account's devices may be in (absent: 100, 0: cannot join)                         |
| `maxGroupMembers`             | int >= 1, null | optional: people per group owned by the account (absent: 25)                                           |
| `maxGroupDevices`             | int >= 1, null | optional: devices per group owned by the account (absent: 50)                                          |

Group limits (`grp`, optional): an object with only the four group fields above
(`maxCreatedGroups`, `maxGroups`, `maxGroupMembers`, `maxGroupDevices`), same types and
bounds, each optional. The server merges them into the entitlements; a field also set in
`ent` (including `null`) wins. A control plane that also serves relays from before group
chats sends the group limits here: those relays parse `ent` strictly but ignore claims
they do not know. Any other field, or a value out of bounds, makes the token `invalid`.

The compact token is at most 3584 characters: it must fit the 4 KiB pre-auth `hello`
frame (`transport.md` section 2). Recommended lifetime: 15 minutes (built-in default). Plan changes take effect at the
next refresh; immediate effects use the admin API.

Server verification (fail closed): signature with a key from the issuer's JWKS using
an allowed algorithm, `typ`, `iss`, `aud`, `exp`/`iat` with 60 s clock skew tolerance,
`iat` not in the future (beyond the skew), required claims, entitlements schema, `grp`
schema when present,
maximum lifetime; then the account must not be suspended or deleted. Results: valid,
`invalid` (malformed, bad signature, unknown key, wrong algorithm or `typ`, wrong
issuer or audience, bad claims, suspended or deleted account), `expired`,
`unavailable` (JWKS could not be fetched or
parsed; the token is rejected). With an external issuer the server fetches the JWKS
over HTTPS (5 s timeout), caches it up to 10 minutes and refetches on an unknown `kid`
(at most every 30 s).

Account ids are never reused. After an account is deleted, its id stays reserved and
tokens naming it are rejected; a control plane that recreates the user must use a new
account id.

Handles: every access token carries `handle`, the account's human-readable name on
this server; clients show contacts as `handle@server`. Rules for control planes: 1-32
characters of `[a-z0-9._-]` (already lowercase; tokens with any other value are
rejected), unique among the control plane's accounts at any time, and stable (a
rename is a deliberate action, not a side effect of login). The built-in control
plane uses the normalized login name. An external control plane chooses and provides
it (for example a username from its identity provider, normalized to the pattern).
The server records the handle of each verified token on the account together with the
token's `iat`. Only a token issued strictly later (a greater `iat`) than the one that set
the account's current handle, and than the one that set the handle on the account
holding it now, can change it; if a handle moved to another account, the previous
holder loses it. A still valid token issued before a rename therefore cannot take a
handle back. (Tokens of the same second do not override each other; the next refresh
applies a rename.) The server shows the handle to peers, for example in the connect flow. Handles are attested by the
control plane and the server only: they are not end-to-end verified. A malicious or
compromised server or control plane can present any handle; the cryptographic
identity of a contact is its device key, confirmed by the connect flow (PAKE) or a
vouched contact, never the handle.

The built-in issuer publishes its keys at `GET /.well-known/jwks.json`: the active
key, plus retired keys until every access token they may have signed has expired.

## 4. Signatures (hooks and events)

Decision hook requests, decision hook responses and event deliveries carry:

```
Collab-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, S1)>,v2=<hex HMAC-SHA256(secret, S2)>

S1 = "<t>.<raw body>"
S2 = "collab-signature-v2" LF <purpose> LF <relay audience> LF <t> LF <raw body>
```

- `secret` is a shared webhook secret (at least 32 characters) configured on both
  sides. The server takes a list (`COLLAB_CP_WEBHOOK_SECRETS`, comma separated, at
  most 4; `COLLAB_CP_WEBHOOK_SECRET` for a single one): the first signs what the
  server sends, every one is accepted when verifying hook responses.
- `LF` is one byte 0x0A. `<purpose>` names the message kind: `hook-request` (server
  to control plane), `hook-response` (the answer) or `event` (event delivery).
  `<relay audience>` is the relay's token audience (`COLLAB_TOKEN_AUDIENCE`,
  section 3), byte for byte. Relays refuse audiences containing C0 control
  characters (U+0000 to U+001F) or DEL, so the fields of `S2` cannot run into
  each other; a control plane may restrict audiences further.
- `v1` signs only the timestamp and body. `v2` also binds the relay and the
  message kind: a message signed for one relay is not valid for another relay
  that shares the secret (control planes give each relay its own audience,
  section 3), and a hook request cannot be passed off as an event or an answer.
- The receiver recomputes the HMAC over the exact raw body bytes, compares in constant
  time, and rejects the message if `|now - t| > 300`, with `now` in whole unix
  seconds (replay window 5 minutes).
- Parsing: the header is comma separated `key=value` parts (whitespace around keys
  and values is ignored). `t` is 1 to 12 decimal digits without leading zeros and
  is used in `S1`/`S2` exactly as sent. A header with more than one `t`, a part
  without `=`, or a malformed `v1`/`v2` value (not 64 lowercase hex digits) is
  invalid as a whole, in either mode.
- Several `v1` and several `v2` values may be present (secret rotation, one per
  signing secret); one match suffices. Receivers ignore keys they do not know and
  may refuse a header longer than 1024 characters or with more than 8 values of one
  version.
- Receivers dedup by message id (`id` field) within the replay window.

Versions. Senders send both `v1` and `v2` (one of each per signing secret). A
receiver runs in one of two modes:

- compatible (the relay's default in contract version 1): a matching `v2` or a
  matching `v1` is accepted. A receiver should log a warning when `v2` values are present
  but none matches while a `v1` does (usually a wrong audience on one side).
- `v2` required: only a matching `v2` is accepted; `v1` values are ignored. The
  relay binding protects only receivers in this mode: whoever replays a message can
  remove its `v2` values.

Adding `v2` is backwards compatible (contract version stays 1): receivers that
predate it ignore the unknown key and check `v1`. A control plane chooses its own
default mode; one that requires `v2` by default must be updated after its relays
(or told to accept `v1` from relays that predate `v2`). Rollout without downtime:
(1) update both sides, in any order, to versions that send `v1` and `v2` and
verify in compatible mode; (2) once a receiver sees valid `v2` values from its peer, switch
it to `v2` required (relay: `COLLAB_CP_REQUIRE_SIGNATURE_V2=1`; control planes:
their own setting). A future contract version will make `v2` mandatory and drop
`v1`. Test vectors: `spec/test-vectors/control-plane-signatures.json`.

Rotation without downtime: (1) the control plane starts accepting the new secret
besides the old one; (2) the server is configured with `new,old` (signs with the new
secret, still accepts answers signed with the old one); (3) the control plane signs
with the new secret; (4) both sides drop the old secret.

## 5. Decision hooks (server -> control plane)

`POST <decision hook URL>` with a signed JSON body, only for rare events, never per
message:

```json
{
	"version": 1,
	"id": "<uuidv7, unique per request>",
	"type": "canRegisterDevice",
	"sentAt": 1767225600000,
	"request": {
		"accountId": "a1",
		"deviceId": "<device id>",
		"activeDevices": 2
	}
}
```

| `type`                 | `request`                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `canRegisterDevice`    | `{ accountId, deviceId, activeDevices }` (non-revoked devices before this registration) |
| `canOpenConnectWindow` | `{ owner: { deviceId, accountId } }`                                                    |
| `canConnect`           | `{ from: { deviceId, accountId }, to: { deviceId, accountId }, sameAccount }`           |

The control plane answers 2xx with a signed JSON body:

```json
{
	"requestId": "<id of the request>",
	"allow": false,
	"reason": "external users not allowed"
}
```

`reason` is optional, at most 200 characters, and may be shown to the user. Before it
goes into a frame the server replaces control, format and separator characters with
spaces and cuts it to 200 UTF-8 bytes. A `canConnect` reason is shown to both users
(the typer reads a reason written about the owner's account and the other way round),
so do not put account details in it.

`canConnect` is called twice per connection: when a typer joins a window (before the
window is consumed; a deny answers `forbidden` and leaves the window open) and again
after both users accepted, before the contact is created (`connect.md` section 5).

The server denies (fails closed) when: no answer within 3 seconds, connection error,
redirect, non-2xx status, missing or invalid response signature, body not JSON or not
matching the schema, `requestId` different from the request `id`, or a body larger
than 64 KiB (counted on the received bytes, whatever `Content-Length` says). The
reason reported to the client is then `control_plane_unavailable`.

The built-in control plane allows every request (no business rules; limits come from
the configured entitlements).

## 6. Admin API (control plane -> server)

Base path `/admin/v1` on the relay server. `Authorization: Bearer <admin API key>`
(at least 32 characters, `COLLAB_ADMIN_API_KEY`), compared in constant time. Without a
configured key the admin API does not exist (every `/admin/` path is 404). Wrong or
missing key: 401. Responses are JSON with `Cache-Control: no-store`. Error bodies are
`{ "code": string, "message"? }`.

| Method and path                       | Body                                  | Success                                                                            | Errors                                             |
| ------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /accounts`                      | `{ loginName, password, accountId? }` | 201 `{ accountId, loginName }`                                                     | 400, 409 `exists`, 404 `not_supported` (external)  |
| `GET /accounts/:accountId`            | -                                     | 200 `{ id, status, createdAt, suspendedAt, devices: [...] }`                       | 404                                                |
| `POST /accounts/:accountId/suspend`   | -                                     | 200 `{ accountId, status: "suspended", disconnected }`                             | 404                                                |
| `POST /accounts/:accountId/unsuspend` | -                                     | 200 `{ accountId, status: "active", disconnected: 0 }`                             | 404                                                |
| `DELETE /accounts/:accountId`         | -                                     | 200 `{ accountId, deleted: true, devices, disconnected }`, 204 (nothing to delete) | 404 (built-in: unknown id)                         |
| `POST /devices/:deviceId/revoke`      | -                                     | 200 `{ deviceId, revoked: true, disconnected }`                                    | 404, 409 `already_revoked`                         |
| `POST /contacts`                      | `{ deviceA, deviceB }`                | 201 `{ deviceA, deviceB, sameAccount, vouched: true, notified }`                   | 400, 404 (device), 409 `exists` / `device_revoked` |
| `DELETE /contacts/:deviceA/:deviceB`  | - (query `scope=vouched` or `any`)    | 200 `{ deviceA, deviceB, sameAccount, vouched, removed: true, notified }`          | 400, 404 (no such contact), 409 `not_vouched`      |

Semantics:

- `POST /accounts` creates a built-in account (built-in control plane only). Login
  names are normalized (NFKC, lowercase) and match `[a-z0-9][a-z0-9._-]{0,31}` (the login name is the handle);
  passwords have 12 to 1024 characters and are stored as argon2id hashes.
- Suspend: the account's live connections are closed immediately (WebSocket close code
  4403, reason `account_suspended`), its refresh tokens are revoked, and its tokens are
  rejected until unsuspended. With an external control plane an account the server has
  not seen yet is created in the suspended state.
- Delete (GDPR): in one transaction, cancels every active task whose sender or
  recipient device belongs to the account (reason `account_deleted`, `tasks.md`
  "Deleted accounts") and deletes the account with its devices, contacts, task
  records, queued items (for and from its devices, including items and results owed
  to other accounts), connect windows, built-in credentials and tokens, and every
  pending event whose subject is the account. Then it closes live connections (4403
  `account_deleted`) and pushes `task_status` of the cancelled tasks to the peer
  devices. One `account.deleted` event is emitted. The delete is idempotent: deleting an
  already deleted account returns 204 without a body (a retry after a lost response).
  With an external control plane an account the server has never seen (the user has
  not connected yet) gets a tombstone and 204, so a still valid token cannot create
  it later. With the built-in control plane an unknown id is 404.
- Tombstones: the account id is kept forever, with the deletion time and nothing else,
  so the id is never reused and tokens naming it are rejected (resurrection of a
  deleted account would otherwise be possible with any token issued before the
  delete). An account id is a pseudonymous identifier; keeping it is necessary to
  enforce the delete itself.
- Event subjects: an event is deleted with an account only when that account is its
  subject (`device.registered`, `device.revoked`, `usage` of the account, and
  `contact.created` or `contact.removed` between two devices of that same account). A
  contact event between two accounts also concerns the other account and is still
  delivered; it carries only device ids. Deleting an account never drops another account's events.
- Outside the delete: server logs and database backups. Logs contain ids (account,
  device, event, key ids), counts, sizes, status codes and timings, never message
  content, login names, passwords, codes, tokens, keys or client addresses; their
  retention is the operator's choice. Backups taken before a delete still contain the
  account until they expire under the operator's backup retention.
- Revoke device: the same operation as `DELETE /v1/devices/self` (transport.md section
  6.2): marks the device revoked (the record is kept) and purges its queue, emits
  `device.revoked`, closes its connections (4403 `device_revoked`) and cancels its
  active tasks (reason `device_revoked`) right away.
- Contacts: creates a contact between two non-revoked devices without the connect flow
  (auto-linking) and marks it as vouched by the control plane: the control plane, not
  the users, vouches for the devices' keys. Emits `contact.created`. The contact list
  reports such links with `link: "vouched"` (transport.md section 6). Clients trust a
  vouched link only when they were configured locally to trust control-plane vouches
  (default off); the flag alone does not protect against a malicious server. After the
  commit the server sends `contacts_changed` (transport.md section 6.3) to every
  connected instance of both devices, on any server of a cluster, so they sync their
  contact lists at once; `notified` counts the instances reached (0 when both are
  offline: they sync at their next `welcome`). On a device that trusts vouches the new
  contact is then usable (trust `vouched`), with no local name and no account handle:
  it is addressed by its device id until the user names it; the device's own display
  name is shown as untrusted text only. Elsewhere it is listed as unverified.
- Remove contact (`DELETE /contacts/:deviceA/:deviceB`, ids in either order): the
  control plane withdraws a link, for example when a member leaves an organization.
  With `scope=vouched` (the default) only a vouched contact is removed; a contact the
  users made themselves (connect code) is left alone and answered with 409
  `not_vouched`. `scope=any` removes it whatever its origin. The removal has the same
  effect on the server as a device's removal (transport.md section 6.2): in one
  transaction the contact and its vouch are deleted, the items queued between the two
  devices are deleted, their active tasks are cancelled (reason `contact_removed`) and
  `contact.removed` is emitted with `by: "control_plane"`; then `task_status` of the
  cancelled tasks and `contacts_changed` go to both devices (`notified` as above). It
  is not a block: nothing about the pair is remembered, `POST /contacts` may link them
  again, and so may a connect code. A contact the server does not have (never linked,
  or already removed) is 404 `not_found`, so a retry after a lost response is safe
  (treat 404 as done). Unknown or malformed device ids are 404 too; the same id twice
  is 400. The clients see the pair disappear from the contact list: a trusted contact
  is marked removed (`server_missing`, shown as "no longer reachable", transport.md
  section 6.3), and comes back (vouched, with its local name) when it is linked again
  and the device trusts vouches. A pair that was vouched and then connected with a
  code keeps `link: "vouched"` on the server, so `scope=vouched` removes it too.

## 7. Events (server -> control plane)

Events are written to an outbox in the same database transaction as the change that
caused them and delivered asynchronously: one signed `POST <events URL>` per event,
header `Collab-Event-Id: <id>`, body:

```json
{
	"version": 1,
	"id": "<uuidv7>",
	"type": "device.registered",
	"createdAt": 1767225600000,
	"data": { "accountId": "a1", "deviceId": "<device id>" }
}
```

| `type`              | `data`                                                                 |
| ------------------- | ---------------------------------------------------------------------- |
| `device.registered` | `{ accountId, deviceId }`                                              |
| `device.revoked`    | `{ accountId, deviceId }`                                              |
| `contact.created`   | `{ deviceA, deviceB, sameAccount }` (`deviceA < deviceB`)              |
| `contact.removed`   | `{ deviceA, deviceB, sameAccount, by }` (`by` below)                   |
| `usage`             | `{ accountId, periodStart, periodEnd, messages, bytes }` (counts only) |
| `account.deleted`   | `{ accountId }`                                                        |

In `usage`, `messages` counts every item the account's devices sent through the relay,
whatever its kind (messages, task events, results, receipts and signals). Events carry
ids and counts only, never content. Receivers acknowledge event types
they do not know (2xx) and ignore them; new types may be added, and new fields in the
`data` of known types (receivers ignore fields they do not know). In
`contact.removed`, `by` is `"device"` when one device removed the other
(`DELETE /v1/contacts/:id`, a user's decision) and `"control_plane"` when the admin API
removed it (`DELETE /contacts/:deviceA/:deviceB`). Servers before `by` was added omit
it; treat a missing `by` as `"device"`. A control plane that auto-links devices must not
link two devices again after a `contact.removed` with `by: "device"` (or without `by`)
unless a user asks for it; after its own removal (`by: "control_plane"`) it may link
them again. Delivery is at least once: any 2xx
acknowledges the event; the receiver deduplicates by `id` (an event may be delivered
again after a server crash between delivery and acknowledgement). Events of one type
are sent in creation order but may overtake each other after retries.

New devices: every registration of a new device emits `device.registered` in the
same transaction. Possession of an account token (for example a refresh token taken
from a device store or a backup) is enough to register a device with a key of the
attacker's choice under the account, and that device is shown to peers with the
account's attested handle. A control plane should therefore surface every
`device.registered` to the user through a channel outside the relay (for example an
email or a notice in its own UI: "a new device was added to your account", with the
device id and time) and offer to revoke it (`POST /devices/:deviceId/revoke`). The
`canRegisterDevice` hook can require a fresh, strong authentication of the user
(step-up) before a new device is accepted.

Vouched links: a control plane must only create contacts (`POST /contacts`) for device
links the user initiated and confirmed (for example "link my new laptop with my desktop"
or "connect me with this colleague"), never automatically on `device.registered`.
Vouching every registered device makes trust in the user's other devices equal to
possession of an account token. Clients trust vouched links only with a local opt-in
(`transport.md` section 6.2), but a control plane that vouches carelessly undoes that
protection for every user who opted in. Organization-managed deployments: see
"Organization-managed links" below.

Retries: exponential backoff starting at 5 seconds, doubling up to 1 hour, each delay
multiplied by a random factor in [0.5, 1). After 30 failed attempts, or when an event
is older than 7 days, it is dead-lettered: logged, kept 7 days for inspection, then
deleted. Delivered events are kept 24 hours, then deleted. Deleting an account deletes
the undelivered events whose subject it is (section 6; never `account.deleted`
itself, never events that also concern another account).

The built-in control plane has no event consumer: events are logged at debug level and
deleted right away.

### Organization-managed links

A control plane may manage organizations whose members' devices are linked to each other
automatically. For such a deployment the following replaces "initiated and confirmed"
of the "Vouched links" rule above, and nothing else:

- Joining an organization is the confirmation. A user joins by an action the user takes
  or accepts in the control plane (creating the organization, accepting an invitation);
  being added by someone else without the user's acceptance does not count. From then
  on the control plane may create vouched contacts (`POST /contacts`) between the
  user's devices and the devices of the other members of that organization.
- New devices: a device registered by a member is linked only after the user confirmed
  that device outside the relay (the `device.registered` notice of this section, or a
  step-up through `canRegisterDevice`), or when the control plane registered the device
  itself: it started the login on behalf of a client it runs for the user, bound the
  device id at authorization (`device_id`), and `canRegisterDevice` admits only that
  device. Never on `device.registered` alone.
- Withdrawal: when two users no longer share an organization (a member leaves or is
  removed, the organization is deleted), the control plane must remove the vouched
  contacts it created between their devices (`DELETE /contacts/:deviceA/:deviceB`,
  section 6, with `scope=vouched`). Contacts the users made themselves with a connect
  code are not the organization's to remove.
- Users decide over the control plane: after a `contact.removed` with `by: "device"`
  (or without `by`), the control plane must not link that pair again, even while both
  users share an organization, unless a user asks for it. A removal with
  `by: "control_plane"` may be followed by a new link.
- Disclosure: the control plane should tell users, before they join, that the devices
  of the organization's members are linked automatically, and that a device trusts such
  links only when it is set to trust control-plane vouches: the user then trusts the
  control plane (and the server operator) to vouch for the members' keys, instead of
  checking them with a connect code (`transport.md` section 6.2). A deployment that
  starts its clients itself may set that trust for them
  (`COLLAB_TRUST_CONTROL_PLANE_VOUCHES`, client documentation); it should say so too.

## 8. Built-in control plane

- Accounts are created by an administrator: admin API `POST /admin/v1/accounts`, or the
  server's admin CLI `create-account <login>
  [--account-id <id>] [--password-stdin]` (also `set-password <login>`), which works on
  the database directly. No self sign-up.
- Transport: the public URL (`COLLAB_PUBLIC_URL`) is the token issuer and the origin
  of the login page, so it must use https; plain http is accepted only for
  `localhost`, `127.0.0.1` and `[::1]`, or with `COLLAB_ALLOW_INSECURE_HTTP=1`
  (development on a trusted network only: passwords and tokens then cross the network
  in clear). The server refuses to start otherwise, and also when the public URL names
  an unspecified address (`0.0.0.0`, `[::]`), the default when only `COLLAB_HOST` is
  set (Docker). https is normally terminated by a reverse proxy in front of the
  server.
- Login page at `GET /auth/authorize`: plain HTML form, no scripts or external assets,
  `Content-Security-Policy: default-src 'none'; style-src 'nonce-...';
  form-action 'self' <loopback origin>; frame-ancestors 'none'; base-uri 'none'`
  (form-action is omitted for `[::1]` redirect URIs because CSP cannot express IPv6
  hosts), `X-Frame-Options: DENY`, `Cache-Control: no-store`, `Referrer-Policy:
  no-referrer`. CSRF: double-submit cookie plus a hidden field holding an HMAC of the
  cookie under a per-process key. The cookie is HttpOnly and SameSite=Strict; with an
  https public URL it is `__Host-collab_csrf` (Secure, `Path=/`, no Domain, so a
  sibling subdomain cannot plant it), otherwise `collab_csrf` with `Path=/auth`.
- Login throttling (in memory, per process). The client address is the TCP peer;
  only when the peer is in `COLLAB_TRUSTED_PROXIES` (comma separated IPs or CIDR
  ranges, default none) the right-most `X-Forwarded-For` entry that is not itself a
  trusted proxy is used. IPv6 clients are grouped by /64. Limits per 15 minute window
  (a count is remembered for one to two windows):
  - per client address: 30 attempts (hard limit, HTTP 429);
  - per login name and client address: 5 failed attempts, then a delay before the
    next attempt of 1 second, doubling with each further failure up to 15 minutes; a
    successful login resets it. Other addresses are not affected by this delay;
  - per login name from all addresses: 200 attempts (hard limit against distributed
    guessing).
    Counters use bounded memory; when full, new keys share one overflow counter (the
    limits saturate) instead of evicting live counters. A 429 carries `Retry-After`.
  - Lockout is possible: the per-name hard limit and the overflow counter trade
    availability for protection against distributed guessing. An attacker with a few
    addresses (7 addresses x 30 attempts) can block new logins of a known login name
    for 15 to 30 minutes, renewable; an attacker with many addresses (for example
    10,000 IPv6 /64 prefixes) can fill the counter table so that new client addresses
    share the saturated overflow counter and cannot log in until the window ends.
    Mitigations: existing sessions are not affected (refresh tokens keep a device
    logged in for up to 90 days without a login); the limits are per process and
    reset with the window; operators who see such an attack can block the source
    networks at the reverse proxy or firewall and should set
    `COLLAB_TRUSTED_PROXIES` correctly so the real client address is counted; a
    deployment that needs stronger guarantees uses an external control plane with
    its own login protection (second factor, risk-based checks).
    Wrong passwords, unknown login names and suspended accounts get the same answer,
    with the same password hashing cost.
- Signing keys: an Ed25519 key generated on first start and stored in the database.
  `admin-cli rotate-signing-key` adds a new key that signs from then on (the running
  server picks it up within one sweep interval); the old keys are retired and stay in
  the JWKS until every access token they signed has expired (access token lifetime +
  sweep interval + 60 s), then they are deleted. `--drop-old` deletes the old keys at
  once (suspected leak: outstanding access tokens become invalid; refresh tokens keep
  working). With `COLLAB_SIGNING_KEY_SECRET` the private keys are wrapped with
  AES-256-GCM under a key derived by HKDF-SHA256 (random salt, `kid` as additional
  data). The secret must be at least 32 random bytes, base64 encoded (for example
  `openssl rand -base64 32`): HKDF does not stretch it, so a passphrase could be
  guessed offline from a stolen database. Previously unwrapped keys are wrapped on the
  next start (or rotation), after which the database is checkpointed and vacuumed so
  the plaintext does not remain in free pages or the WAL; backups taken before still
  contain it. A wrapped key without the right secret stops the server (fail closed).
  The secret is required when the public URL is not loopback (the server refuses to
  start otherwise, unless `COLLAB_ALLOW_UNWRAPPED_SIGNING_KEY=1`); without it the keys
  are stored unwrapped and protected by file permissions only.
- Database file: every entry point (server in either mode, admin CLI) creates the
  data directory with mode 0700 and the database with mode 0600, and restricts an
  existing database and its WAL/SHM files to 0600. `secure_delete` is on, so deleted
  rows are overwritten. Back up the database and the secret separately.
- Entitlements: by default 600 sent items per minute per account
  (`COLLAB_BUILTIN_RATE_LIMIT_PER_MINUTE`) and 120 per device
  (`COLLAB_BUILTIN_DEVICE_RATE_LIMIT_PER_MINUTE`), queue quotas of 256 MiB per device
  and 1 GiB per account (`COLLAB_BUILTIN_MAX_ACCOUNT_QUEUED_BYTES`), devices, envelope
  size and retention unlimited (`COLLAB_BUILTIN_MAX_DEVICES`,
  `COLLAB_BUILTIN_MAX_MESSAGE_BYTES`, `COLLAB_BUILTIN_RETENTION_DAYS`); each a number,
  or `unlimited`. The connection caps (`transport.md` section 3.1) always apply.
- Token lifetimes: `COLLAB_ACCESS_TOKEN_TTL_SECONDS` (default 900),
  `COLLAB_REFRESH_TOKEN_TTL_SECONDS` (default 30 days),
  `COLLAB_REFRESH_FAMILY_TTL_SECONDS` (default 90 days). The issuer is the server's
  public URL (`COLLAB_PUBLIC_URL`), which must therefore be set correctly; the
  audience is `COLLAB_TOKEN_AUDIENCE` (default `collab-server`).
- Decision hooks allow everything.

## 9. External control plane configuration

`COLLAB_CONTROL_PLANE=external` plus `COLLAB_CP_ISSUER`, `COLLAB_CP_JWKS_URL`,
`COLLAB_CP_AUTHORIZATION_URL`, `COLLAB_CP_TOKEN_URL`, `COLLAB_CP_DECISION_HOOK_URL`,
`COLLAB_CP_EVENTS_URL`, `COLLAB_CP_WEBHOOK_SECRETS` (or `COLLAB_CP_WEBHOOK_SECRET`)
and `COLLAB_ADMIN_API_KEY`, all required. Optional: `COLLAB_CP_REVOCATION_URL`
(advertised as `revocationEndpoint`), `COLLAB_CP_ACCEPT_JWT_TYP=1` (accept `typ` `JWT`),
`COLLAB_TOKEN_AUDIENCE` (expected `aud`, default `collab-server`; also the relay
identity in `v2` signatures, section 4), `COLLAB_CP_REQUIRE_SIGNATURE_V2=1` (accept
only `v2` signatures on hook responses, section 4). URLs must use
https; plain http is accepted only for `localhost`, `127.0.0.1` and `[::1]`
(development and tests).

When the control plane is down: existing connections keep working until their tokens
expire, new logins and refreshes fail, decision hooks deny, and events queue up in the
outbox until they are delivered or dead-lettered.
