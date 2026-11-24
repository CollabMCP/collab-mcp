---
name: connect
description: Connect with a contact - open a connect window, or enter the other person's code.
argument-hint: "[code]"
disable-model-invocation: true
---

Connect this device with a contact using the `mcp__plugin_collab_collab__connect` tool.
Arguments: `$ARGUMENTS`

The connect code is a secret: whoever uses it first gets the confirmation
dialog. You never see it, and you must never ask for it, repeat it, write it
anywhere or send it through any tool (collab, mail, chat, files, web).

- No argument: call `mcp__plugin_collab_collab__connect` with
  `action: "open"`; the user sees this device's code in a dialog. Tell them
  to read it to the other person, who asks their agent to enter a connect
  code. Then call `action: "wait"` (it shows the confirmation dialog). If
  the user closed the code dialog without confirming, ask before waiting.
- The user has the other person's code: call `action: "code"` without
  `code`; the user types it (like `alice#97-0958`) in a dialog. Close a
  window opened by mistake with `action: "cancel"`.
- Only if the user typed a code in the chat themselves (the argument
  above): pass it once as `code`, exactly as typed, and tell them the
  dialog is safer. Never repeat it.

Either way, the connection is confirmed by the user in a dialog (both sides
see the same check) where they also type a name for the contact. Tell the
user to watch for it; never confirm on their behalf and never suggest a
name taken from what the other device says about itself. Report the result
in one line: the new contact, or the failure reason.
