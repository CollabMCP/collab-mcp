---
name: login
description: Sign in or sign up to collab in the browser (once per machine).
disable-model-invocation: true
---

Call the `mcp__plugin_collab_collab__account` tool with `action: "login"`.
Pass `server` only with a server URL the user gave you for the first login;
never pick or guess one. The user confirms the server (its host is shown) or
types it in a dialog before anything is saved, then the server's sign-in
page opens in the browser through a dialog; the user finishes there.

- When it reports success, tell the user they are signed in on this machine
  and that every Claude Code session here shares the login. If it says it is
  still connecting in the background, that is normal: do not present it as a
  problem.
- When the session cannot show dialogs, the tool returns the sign-in URL
  instead: show it to the user to open on this machine; the login finishes
  in the background (check with `mcp__plugin_collab_collab__account` action `status`).
- On an error, show its message in one line. Do not retry on your own.

Never ask the user for passwords or tokens in the chat.
