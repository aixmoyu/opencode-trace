# @opencode-trace/viewer

## 0.3.0

### Minor Changes

- b3c89d1: **CLI: `prune`, `delete`, `import` and `migrate` commands.**
  - `opencode-trace prune --older-than <duration> [--keep-last <n>] [--dry-run] [--yes]` — delete sessions by age, preview the plan first. A session tree (a session and its sub-sessions) is removed as a whole: it is kept when any of its members is protected by `--keep-last`, and its age is that of its most recently active member. A tree in which any member has no readable timestamps, or has a record file that cannot be read, is never selected by age and is reported as skipped with the reason. A plan that would remove every session is refused unless `--keep-last` is given explicitly. A tree in which any member has no readable timestamps cannot be placed among the newest trees either, so `--keep-last` keeps it and reports it as skipped instead of removing a newer session in its place. A session with sub-sessions counts as one tree for `--keep-last`, however many sessions it has. Unknown options and extra arguments are rejected, and so is an empty `--keep-last` value.
  - `opencode-trace delete <session-id>... [--dry-run] [--yes]` — delete sessions together with their sub-sessions. When both a parent and one of its sub-sessions are listed, the tree is deleted once.
  - `opencode-trace import <file.zip>... [--to global|local] [--on-conflict prompt|rename|skip|overwrite] [--dry-run]` — import sessions exported with the viewer's export command. Imported records keep their original session IDs. Each file is imported independently and a summary is printed. `--dry-run` validates the archive and prints what would be imported, including the new IDs a `rename` would use. A preview of several files counts the sessions the earlier files would have imported, so under each conflict strategy it reports the same conflicts, new IDs and errors as the real import. A preview changes nothing on disk: it does not create the destination storage, remove an empty directory or write a temporary directory there. When a file in a batch fails, only the directories that file created are removed; sessions that were there before, and sessions an earlier file of the same batch imported, are left in place. A session that already exists in the other storage (global vs. project) is reported as a conflict; `overwrite` only replaces a session that lives in the destination storage, so an import can never create a session that is split between the two storages.
  - `opencode-trace migrate <session-id> --to global|local [--dry-run] [--yes]` — merge a session whose records were split between global (`~/.opencode-trace`) and project (`.opencode-trace`) storage into one location. Existing destination files are never overwritten. The plan lists every file that moves and how the two metadata files are merged: fields that exist only on the source side are carried over, `subSessions` lists are united, and differing values are reported with the side that is kept. Records move first and the merged metadata is written only after every record has landed; if any move fails the records that already moved are put back, so both storages are left unchanged. When the records move into project storage, the session's recording switch and storage preference also stay in global metadata, because that is where the plugin reads them.

  **CLI: a value on a flag that takes none is rejected.**

  `prune`, `delete`, `import` and `migrate` only accept `--dry-run` and `--yes` without a value. `--yes=false` and `--dry-run=true` used to be read as `--yes` and `--dry-run`, which could confirm or skip a deletion the user did not ask for; they now stop the command with an error before anything is read or written.

  **Viewer: trace toggles require POST.**

  `/api/trace/enable` and `/api/trace/disable` now only accept `POST`. A plain `GET` returns `404`, so browser prefetch, link previews and crawlers can no longer switch recording on or off as a side effect. The viewer frontend already used `POST`; external scripts must switch from `curl <url>` to `curl -X POST <url>`.

  **Tooling: ESLint and Prettier.**

  `npm run lint` now runs a type check for the viewer frontend, lints every package and checks formatting. The ESLint warning budget is ratcheted at the current total across the repository, so new warnings fail CI while the existing ones can be paid down over time. The format check only flags files that are newly unformatted relative to `origin/main`, so it does not require reformatting the whole repository.

### Patch Changes

- Updated dependencies [b3c89d1]
  - @opencode-trace/core@0.2.0

## 0.2.0

### Minor Changes

- d8498b6: Make the Timeline layout resizable. Drag the seam under the activity chart to change its height, and the seam between the request list and the inspector to change their split; the grips also respond to arrow keys, Home/End, and reset on Enter or a double click. Both sizes are remembered across sessions, and on narrow screens the stacked split becomes a vertical seam.

### Patch Changes

- 85376c0: Report the assigned port when starting the Viewer with `--port 0` and reject malformed record IDs instead of opening a record with a matching numeric prefix.

## 0.1.0

### Minor Changes

- 9ae985c: Support OpenCode 2 HTTP hooks alongside OpenCode 1, add OpenTelemetry GenAI trace export and a turn-based request inspector, and improve tool correlation, token counts and context diffs.

  Single-number CLI request ranges now include the final request.

  Explore input, model and tool events on a zoomable timeline. Filter requests by dragging across the overview, inspect first-chunk latency and navigate long sessions with a virtualized event list.

- 9ae985c: Measure tool executions with OpenCode 1 and 2 hooks. Display measured durations and parallel calls in the Viewer and preserve tool spans in ZIP backups and OTLP exports.

### Patch Changes

- 9ae985c: Release disconnected title reservations and prevent late tool callbacks from writing into replacement sessions. Include matched tools in Wall Time, separate overlapping model requests, keep dense tracks scrollable and improve zoom labels and handling of invalid or zero durations.
- 9ae985c: Coordinate first writes, fallback recovery and confirmed deletion across processes. Release storage after deletion, surface damaged configuration and pause affected scopes. Add optional Mini command feedback, keep paused titles unchanged and reject storage flags on disable.
- 733e43a: Decode compressed OpenCode requests before recording. Recover streamed replies, tool calls, models and usage from intact responses when the original input is unavailable, and explain missing input in the viewer.
- 9ae985c: Show model requests in proportion to their recorded duration by default, compressing idle time. Keep equal-width events available for sessions without timing data.
- 9ae985c: Reject stale deletion confirmations when a session changes or is recreated. Release abandoned OpenCode 2 request reservations after a disconnect and let users preserve interrupted writes separately before retrying an export or deletion preview.
- 9ae985c: Reserve trace IDs across processes and recover both storage locations without overwriting records. Respect live configuration changes, validate trace commands, isolate command feedback from model inputs, sync session titles and preserve HTTP data when SSE capture fails. Keep sessions in one directory and warn on older split recordings.
- 9ae985c: Recover abandoned request reservations safely during export and deletion. Clean up obsolete cross-directory links and empty storage placeholders, reject cyclic ZIP imports, and show unavailable parent sessions without a broken link.
- 473313a: Preserve storage results during lock cleanup, recover backups without duplicates, and export or delete recordings with obsolete child links. Confirm all Viewer deletions, restrict unauthenticated access to localhost, and quarantine abandoned files together. Repair invalid settings with a single enable command, launch the installed Viewer from the CLI and report GenAI media, provider and cache write usage accurately.
- 9ae985c: Keep imported session trees independent, verify cascade deletions, and recover incomplete timeline indexes. Fix Viewer authentication, trace settings, ZIP feedback, record navigation, request classification and mobile layout.
- 9ae985c: Back up complete session trees across global and project storage and verify membership before deletion. Prevent import collisions, keep orphan sessions accessible, and align session listings with source records. Refresh edited timeline rows and preserve streaming latency statistics across cached reads and restarts.
- Updated dependencies [9ae985c]
- Updated dependencies [9ae985c]
- Updated dependencies [733e43a]
- Updated dependencies [9ae985c]
- Updated dependencies [9ae985c]
- Updated dependencies [9ae985c]
- Updated dependencies [9ae985c]
- Updated dependencies [473313a]
- Updated dependencies [9ae985c]
- Updated dependencies [9ae985c]
- Updated dependencies [9ae985c]
  - @opencode-trace/core@0.1.0

## 0.0.7

### Patch Changes

- chore: 升级到 0.0.7
- Updated dependencies
  - @opencode-trace/core@0.0.7
