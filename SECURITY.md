# Security policy

collab-mcp is in development and not ready for use; there are no supported releases
yet. Security reports are still welcome.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub: the
repository's **Security** tab, then **Report a vulnerability**.

Include what is affected (package, file, protocol section), how to reproduce it and
what an attacker gains. You will get an answer as soon as possible; please give us a
reasonable time to fix the problem before you disclose it.

## Scope

In scope: the protocol and its specification (`spec/`), the cryptography
(`packages/crypto`), the relay server, the client library, the CLI and the
connectors. The security model is described in [docs/architecture.md](docs/architecture.md)
and the [user guide](docs/user-guide.md).
