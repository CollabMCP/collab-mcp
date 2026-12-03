# Releasing the client packages

These packages are published to npm, all at the same version:

| Package                      | What it is                                                   |
| ---------------------------- | ------------------------------------------------------------ |
| `@collab-mcp/crypto`         | the encryption core (Rust compiled to WebAssembly, embedded) |
| `@collab-mcp/protocol`       | schemas, envelopes, the task state machine                   |
| `@collab-mcp/client-core`    | device store, networking, contacts, tasks, policies          |
| `@collab-mcp/cli`            | the `collab` command and the CLI commands as a library       |
| `@collab-mcp/connector-core` | the harness-neutral MCP server, tools and dialogs            |

The connectors and the plugin are not published this way.

In this repository the packages export their TypeScript source. What is published is
compiled: JavaScript with type declarations, so the packages work under Node (which does not
strip types from files in `node_modules`) as well as Bun. The workspace dependencies between
them are pinned to the release's version. `CLI_VERSION` and the MCP server's version report
it too. Nothing else in the repository changes for a release; the version comes from the
tag.

## Cutting a release

1. On `main`, with CI green:

   ```
   git tag v0.1.0
   git push origin v0.1.0
   ```

2. `.github/workflows/release.yml` runs the CI checks, checks that the tag is on `main`,
   builds the tarballs and publishes them in dependency order. A pre-release
   (`v0.1.0-rc.1`) goes under the npm dist-tag `next`; any other version under `latest`.
   A rerun skips the packages already published at that version.

A published version cannot be replaced. To fix a release, publish a new version.

To see what would be published, without publishing:

```
bun run release:pack --version 0.1.0
```

The staged packages are in `out/release/stage/<package>`, the tarballs in
`out/release/tarballs`.

## Compatibility

A release states which protocol version it speaks (`PROTOCOL_VERSION` in `protocol`). A
change that an older relay or an older client cannot handle needs a new protocol version
or a deprecation first, named in the release notes.

## One-time setup

Done once per package, by an owner of the npm organization:

1. **The first version by hand.** npm can only configure trusted publishing on a package
   that exists, so the first version is published from a maintainer's machine, logged in
   to npm with two-factor authentication:

   ```
   bun run release:pack --version 0.1.0
   cd out/release/tarballs
   npm publish collab-mcp-crypto-0.1.0.tgz --access public
   npm publish collab-mcp-protocol-0.1.0.tgz --access public
   npm publish collab-mcp-client-core-0.1.0.tgz --access public
   npm publish collab-mcp-cli-0.1.0.tgz --access public
   npm publish collab-mcp-connector-core-0.1.0.tgz --access public
   ```

   Then tag that commit `v0.1.0` and push the tag; the workflow finds every package
   already published and skips it.

2. **Trusted publisher.** On npmjs.com, for each package: Settings -> Trusted Publisher ->
   GitHub Actions, with organization `CollabMCP`, repository `collab-mcp`, workflow
   `release.yml`, environment `npm`.

3. **Tokens off.** For each package: Settings -> Publishing access -> "Require two-factor
   authentication and disallow tokens". Trusted publishing keeps working.

4. **GitHub environment.** In this repository: Settings -> Environments -> `npm`, with a
   deployment rule that allows only tags matching `v*`. Optionally, required reviewers, so
   a release waits for an approval.
