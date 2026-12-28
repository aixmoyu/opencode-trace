---
"@opencode-trace/core": patch
"@opencode-trace/plugin": patch
"@opencode-trace/viewer": patch
---

Decode compressed OpenCode requests before recording. Recover streamed replies, tool calls, models and usage from intact responses when the original input is unavailable, and explain missing input in the viewer.
