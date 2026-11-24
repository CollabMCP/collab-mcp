---
name: status
description: Show the collab account, this session's instance name, connection status and the status line snippet.
disable-model-invocation: true
---

Call the `mcp__plugin_collab_collab__account` tool with `action: "status"` and show, in a few lines:
account (signed in or not), device name, this session's instance name,
connection status, where the device keys are stored, and pending items.
Also show the "Idle watcher:" line as it is (whether this session can be
woken while idle). When it says the last watcher ended abnormally, add that
the user can run the status line launcher (the path below) with `doctor` in
a terminal for a full check they can paste to support.

Then show the status line setup (Claude Code plugins cannot set the status
line themselves). The tool result has a line "Status line launcher: <path>
(statusLine command ...)". Use exactly that path and command; never guess
or construct a path yourself:

```json
{
	"statusLine": {
		"type": "command",
		"command": "<the statusLine command from the tool result>"
	}
}
```

The launcher (created on session start in the plugin's data directory)
survives plugin updates. It prints e.g. `collab: 2` (items waiting for the
session). If the tool says the launcher is not available, say so instead of
showing a snippet. If the user already has a status line, suggest appending
the launcher's output to their script instead.
