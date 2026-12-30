# @opencode-trace/viewer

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
