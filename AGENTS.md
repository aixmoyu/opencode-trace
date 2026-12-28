# AGENTS.md - OpenCode Trace

## Project Structure

Monorepo with npm workspaces + turbo, 4 packages under `packages/*`. Build order is managed by `tsc -b` via project references.

| Package | Purpose | Key Dependencies | Exports |
|---------|---------|------------------|---------|
| `@opencode-trace/core` | Core (parse, store, query, record, state, format, transform) | zod, winston | `.` + `./state` subpath |
| `@opencode-trace/cli` | CLI tool (`opencode-trace`) | core | `bin: opencode-trace` |
| `@opencode-trace/plugin` | OpenCode plugin (intercepts fetch) | @opencode-ai/plugin, core | plugin entry |
| `@opencode-trace/viewer` | Web viewer (`opencode-trace-viewer`) | fastify, vue, core | `bin: opencode-trace-viewer` |

Root `.opencode/opencode.json` loads `@opencode-trace/plugin`.

## Commands

```bash
npm run build           # turbo run build (dependsOn: ^build — core first)
npm run build:frontend  # turbo run build:frontend — Vite build for viewer Vue app
npm run test            # turbo run test (dependsOn: build — always builds first)
npm run clean           # turbo run clean (rm -rf dist *.tsbuildinfo)
npm run dev             # concurrently "tsc -b --watch" "nodemon viewer"
npm run cli             # node packages/cli/dist/index.js
npm run viewer          # node packages/viewer/dist/cli.js
npm run lint            # vue-tsc for the Viewer after building core
npm run test:st         # installed packages with OpenCode 2.6.7 on Linux after build
```

## Testing

- Vitest, tests colocated: `packages/*/src/**/*.test.ts`
- Root Vitest discovers the four workspace projects and uses each package's configuration.
- Use unit tests for parser variants, accounting, ranges and timeline projection. Use Vue Test Utils with jsdom for UI state and asynchronous selection.
- Use Node and Fastify injection for HTTP contracts. Use real temporary directories for cache invalidation, recovery, deletion and locking on both Linux and Windows.
- Keep `tests/system` focused on installed npm packages, host hooks, the compiled Viewer and CLI/HTTP interoperability. It uses an isolated home and a loopback model. Verify layout and hit-testing in a browser when changing the timeline.
- Tests always run after build (turbo `dependsOn: ["build"]`)

## Build Quirks

- **Clean always** after stale builds: `rm -rf dist *.tsbuildinfo` — tsbuildinfo files cause `tsc -b` to skip rebuilding
- **Viewer build is two-phase**: `tsc` (server) → `npm run build:frontend` (Vite/vue → `dist/public/`)
- **Viewer tsconfig** excludes `src/frontend/` — the Vue app has its own Vite build
- No eslint, prettier, or formatter config exists in this repo.

## Release Process

Monorepo versioning is managed by [Changesets](https://github.com/changesets/changesets).
**Do NOT manually edit `version` fields in any `packages/*/package.json`** — Changesets owns them.

### Developer Workflow

1. After making code changes, declare the change:

   ```bash
   npx changeset
   ```

   Interactive prompt: pick affected packages (space-separated) → bump level (major/minor/patch) → changelog message.
   This creates `.changeset/<random-name>.md` — **commit this file with the PR**.

2. Open a PR to `main`. CI runs normal build + tests.

3. On merge, `.github/workflows/changesets.yml` calls the read-only CI workflow. After both platforms pass it detects pending changesets and automatically
   opens/updates a **`Version Packages`** PR containing the version bumps, internal dependency
   updates, and `CHANGELOG.md` entries for each affected package.

4. A maintainer merges the version PR. After verification the workflow publishes unpublished versions to npm with provenance and creates GitHub Releases.

### Internal Dependency Sync

`config.json` has `updateInternalDependencies: "patch"`. When `core` is bumped, the
`"@opencode-trace/core": "x.y.z"` reference in `cli` / `plugin` / `viewer`
is auto-bumped in the `Version Packages` PR. No manual cross-package edits.

### Local Manual Escape Hatch

If CI is unavailable, you can do the whole flow locally:

```bash
npm run version      # bump versions, update the lockfile and generate CHANGELOG
npm run release      # build and publish with an authenticated npm maintainer account
```

### Release authentication

The Changesets workflow uses the built-in GitHub token to open version PRs and create releases.
Keep the repository setting allowing Actions to create PRs enabled. A maintainer merges each version PR.
For npm, configure each package to trust `aixmoyu/opencode-trace` and the workflow file `changesets.yml`.
The workflow uses GitHub OIDC with `id-token: write`. See [.changeset/README.md](.changeset/README.md).

## Windows CI Compatibility (IMPORTANT)

This project runs CI on both Linux and Windows. File system behavior differs significantly:

### MUST Follow
- **`fs.rename()` is NOT atomic on Windows (NTFS)**. Unlike POSIX, Windows rename can fail
  with `EACCES`/`EPERM` if the destination is locked (antivirus, delayed flush). All rename
  operations in this project use `safeRename()` with retry logic (3 retries, exponential backoff).
  NEVER use bare `fs.rename()` for `.tmp → final` atomic write patterns — always use `safeRename()`.
- **Test file polling MUST match assertion filters**. `waitForFiles()` and similar helpers must
  use the SAME file filter regex as the assertion (e.g. `/^\d+\.json$/`). Using `.endsWith(".json")`
  counts `metadata.json` and can cause early return with fewer record files than expected, especially
  on slow Windows CI where writes take longer.
- **Always flush before assertions**. After async writes, call `plugin.flush()` (or equivalent)
  before reading the filesystem. Windows I/O is slower and NTFS metadata caching means `readdirSync`
  may not immediately reflect completed writes.
- **Test timeouts on Windows need margin**. The default `waitForFiles` timeout (5s) is sufficient
  but tight on Windows CI. If tests become flaky, increase rather than decrease.
- **Tests MUST build file paths with `path.join` / `path.resolve` + `os.tmpdir()`**. Hardcoded
  POSIX-style paths in assertions (e.g. `expect(writeFileSync).toHaveBeenCalledWith("/tmp/out/main.json", ...)`)
  are a CI trap: on Linux they happen to match `path.join("/tmp/out", "main.json")`, but on
  Windows `path.join` produces backslashes (`\\tmp\\out\\main.json`) and `path.resolve` on a
  POSIX-style absolute path prepends the cwd drive (e.g. `D:\tmp\out\main.json`). Always
  build both the test input and the expected value with the same `path` helpers used by the
  implementation. Example:
  ```ts
  import { tmpdir } from "node:os";
  import { join, resolve } from "node:path";

  const OUT = resolve(join(tmpdir(), "metadata-out.json"));
  await cmdExport(["-o", OUT]);                       // input
  expect(writeFileSync).toHaveBeenCalledWith(OUT, …); // expected (same value on every OS)
  ```

### MUST NOT Do
- **NEVER use bare `fs.rename()` for production write paths**. Always use `safeRename()` from
  `AsyncWriteQueue` which retries on Windows transient lock errors.
- **NEVER use `.endsWith(".json")` to count record files in tests**. This matches `metadata.json`,
  `config.json`, and other non-record files. Use `/^\d+\.json$/` or a specific regex.
- **NEVER assume file writes are immediately visible in directory listings on Windows**. Always
  flush the write queue and poll for file appearance before asserting file counts.
- **NEVER hardcode POSIX-style paths (`/tmp/...`, `/var/...`) in test assertions or
  `mock.calls` expectations**. This silently passes on Linux/macOS and breaks on Windows CI
  because the implementation uses `path.join` / `path.resolve` which produce platform-native
  separators. Construct paths with `path.join(tmpdir(), "...")` (or `path.resolve(join(tmpdir(), "..."))`)
  on both sides of the assertion.

## Architecture Principles

### File System is Source of Truth
No database. All data lives in `~/.opencode-trace/` as files:
```
~/.opencode-trace/
├── config.json              # Global state (JSON, atomic writes via .tmp+rename)
├── <session-id>/            # Per-session directory
│   ├── {seq}.json           # Raw TraceRecord (source of truth)
│   ├── {seq}.sse            # Raw SSE stream (if streaming)
│   ├── {seq}.parsed         # Parsed conversation cache (detectAndParse output)
│   ├── timeline.ndjson      # Summary index (one JSON line per record, append-only)
│   └── metadata.json        # Session metadata
```

## Parsed Cache Versioning (IMPORTANT)

`{seq}.parsed` is a **cache** of `detectAndParse(record)`. When changing the parsed output format
(`Conversation` type fields, `Block` types, provider parser output), you MUST increment
`PARSED_CACHE_VERSION` in `packages/core/src/parse/index.ts`.

This guarantees the viewer detects stale cached files after a core/plugin upgrade and falls
back to re-parsing from `{seq}.json`.

- **Increment when**: Conversation type structure changes (field added/renamed/removed)
- **Do NOT increment when**: Only parser *logic* changes but output format stays the same
- **Consequence of forgetting**: Viewer silently serves stale parsed data

## Read Performance Hierarchy

The viewer reads data in priority order — each fallback is slower but always correct:
1. **timeline.ndjson** — lightweight summary index (fastest, no parsing)
2. **{seq}.parsed** — cached full parse result (fast, skips detectAndParse)
3. **{seq}.json + detectAndParse()** — source of truth (slowest, always correct)

When `timeline.ndjson` is missing/corrupted, the viewer falls back to scanning JSON files
and asynchronously rebuilds the ndjinx.

## Real-Time Updates

- **chokidar** watches trace directories (global + local) for file changes
- **SSE** (`/api/events`) pushes events to the frontend: `record:added`, `record:deleted`,
  `record:updated`, `session:created`, `session:deleted`
- Frontend uses `useSSE()` composable → `watch(refreshKey)` → re-fetch endpoints
- When `{seq}.json` is deleted, the chokidar `unlink` handler also cleans up the
  corresponding entry from `timeline.ndjinx` to prevent ghost records

## Viewer

- **Port**: 3210 (default), `--no-open` to skip browser launch
- Fastify server with Vue SPA frontend (vite-built to `dist/public/`)
- Serves `index.html` via SPA fallback (`setNotFoundHandler`)
- API prefix: `/api/` (sessions, timeline, metadata, records, export, import, trace control)

## Plugin

- Loaded via OpenCode plugin system (`@opencode-ai/plugin` SDK)
- Core module re-exported from `.` (not `./dist/index.js` — actual entry is `./dist/trace.js`)

## Trace Enable/Disable Logic (Scope & Storage)

### Scope Model

Three independent scopes control whether tracing is enabled:

| Scope | Config Location | Description |
|-------|----------------|-------------|
| `global` | `~/.opencode-trace/config.json` → `global_trace_enabled` | All projects, all sessions |
| `local` | `<project>/.opencode-trace/config.json` → `global_trace_enabled` | This project folder only |
| `session` | Session `metadata.json` → `trace_enabled` | Current session only |

### Enable Resolution (largest scope wins)

```
global_trace_enabled === true  →  tracing is ON (regardless of local/session)
global_trace_enabled === false →  check local
  local global_trace_enabled === true  →  tracing is ON
  local global_trace_enabled === false →  check session
    session trace_enabled === true  →  tracing is ON
    session trace_enabled === false →  tracing is OFF
    session trace_enabled === null  →  tracing is OFF (default)
```

Implemented in `TracePlugin.shouldRecord(sessionId)` in `packages/plugin/src/plugin-instance.ts`.

### Storage Model

Two storage locations:

| Storage | Path | Description |
|---------|------|-------------|
| `global` | `~/.opencode-trace/` | User home directory (default) |
| `local` | `<project>/.opencode-trace/` | Project directory |

### Storage Resolution

```
recorded session  →  keep its original directory, pause if split across both
new session has storage_preference  →  use session preference
session has no preference       →  use global config storage_preference (default: "global")
```

Implemented in `TracePlugin.resolveTraceDir(sessionId)` in `packages/plugin/src/plugin-instance.ts`.

### Config File Format

**Global config** (`~/.opencode-trace/config.json`):
```json
{
  "global_trace_enabled": false,
  "storage_preference": "global",
  "plugin_enabled": true,
  "current_session": null,
  "schema_version": 1
}
```

**Local config** (`<project>/.opencode-trace/config.json`):
```json
{
  "global_trace_enabled": false,
  "storage_preference": "global",
  "plugin_enabled": true,
  "current_session": null,
  "schema_version": 1
}
```

**Session metadata** (`<trace-dir>/<session-id>/metadata.json`):
```json
{
  "title": "Session Title",
  "parentID": null,
  "subSessions": [],
  "trace_enabled": null,
  "storage_preference": null,
  "folderPath": "/path/to/project",
  "startedAt": "2024-01-01T00:00:00Z"
}
```

### User Commands (Slash Commands)

`/trace` is a slash command for users to control recording:

```
/trace on [-g] [-l] [-s] [-d global|local]
/trace off [-g] [-l] [-s]
/trace status
/trace help
```

Scope flags (can combine multiple):
- `-g`, `--global` — Global scope (all projects, all sessions)
- `-l`, `--local` — Local scope (this project folder)
- `-s`, `--session` — Session scope (current session only)
- Default: `-g` if no scope flag given

Storage flag:
- `-d`, `--dir <global|local>` — Where to save traces (default: global)

### Agent Tools

Three tools registered for AI agents. Agent tools only operate at the **session** level:

| Tool | Parameters | Description |
|------|-----------|-------------|
| `trace_on` | (none) | Enable tracing for current session |
| `trace_off` | (none) | Disable tracing for current session |
| `trace_status` | (none) | Show all scope statuses and effective state |

### StateManager API (packages/core/src/state/index.ts)

Key methods for scope/storage management:

```typescript
class ConfigManager {
  // Global state
  getGlobalState(key: string): string
  setGlobalState(key: string, value: string): void

  // Session state
  getSessionEnabled(sessionId: string): boolean
  setSessionEnabled(sessionId: string, enabled: boolean): void

  // Storage preference
  getStoragePreference(): "global" | "local"
  setStoragePreference(pref: "global" | "local"): void
  getSessionStoragePreference(sessionId: string): "global" | "local" | null
  setSessionStoragePreference(sessionId: string, pref: "global" | "local"): void

  // Combined check
  isTraceEnabled(sessionId?: string): boolean
}
```

### Record Control API (packages/core/src/record/control.ts)

Exported functions for external use:

```typescript
// Scope enable/disable
setGlobalTraceEnabled(enabled: boolean, traceDir?: string): void
getGlobalTraceEnabled(traceDir?: string): boolean
setSessionEnabled(sessionId: string, enabled: boolean, traceDir?: string): void
getSessionEnabled(sessionId: string, traceDir?: string): boolean
shouldRecord(sessionId?: string, traceDir?: string): boolean

// Storage preference
setStoragePreference(pref: "global" | "local", traceDir?: string): void
getStoragePreference(traceDir?: string): "global" | "local"
setSessionStoragePreference(sessionId: string, pref: "global" | "local", traceDir?: string): void
getSessionStoragePreference(sessionId: string, traceDir?: string): "global" | "local" | null
```
