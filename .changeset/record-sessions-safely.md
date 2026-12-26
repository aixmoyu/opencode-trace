---
"@opencode-trace/core": patch
"@opencode-trace/plugin": patch
"@opencode-trace/cli": patch
"@opencode-trace/viewer": patch
---

Reserve trace IDs across processes and recover both storage locations without overwriting records. Respect live configuration changes, validate trace commands, isolate command feedback from model inputs, sync session titles and preserve HTTP data when SSE capture fails. Keep sessions in one directory and warn on older split recordings.
