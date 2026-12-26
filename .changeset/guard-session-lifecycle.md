---
"@opencode-trace/core": patch
"@opencode-trace/plugin": patch
"@opencode-trace/viewer": patch
---

Reject stale deletion confirmations when a session changes or is recreated. Release abandoned OpenCode 2 request reservations after a disconnect and let users preserve interrupted writes separately before retrying an export or deletion preview.
