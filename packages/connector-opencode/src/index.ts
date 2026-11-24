// Public API of the OpenCode connector: the OpenCode profile, the MCP
// server, the hook adapter, the idle watcher and the installer.

export const packageName = "@collab-mcp/connector-opencode";

export * from "./adapter.ts";
export * from "./cli.ts";
export * from "./install.ts";
export * from "./profile.ts";
export * from "./server.ts";
export * from "./watch.ts";
