# @opencode-trace/viewer

opencode-trace Web viewer for visualizing AI session trace data.

[![npm version](https://img.shields.io/npm/v/@opencode-trace/viewer)](https://www.npmjs.com/package/@opencode-trace/viewer)

## Installation

```bash
# Global install
npm install -g @opencode-trace/viewer

# Or use npx (no installation required)
npx @opencode-trace/viewer
```

## Usage

```bash
# Start Viewer
npx @opencode-trace/viewer

# Or (if globally installed)
opencode-trace-viewer

# Or (via CLI)
opencode-trace viewer
```

```bash
# Start Viewer with custom trace directory
opencode-trace-viewer -d /path/to/traces

# Start Viewer on a custom port without opening the browser
opencode-trace-viewer -p 4000 -n
```

The Viewer opens http://localhost:3210 by default. Without an API key it only listens on the local machine. Setting an API key allows connections on all IPv4 interfaces.

### Options

| Option | Description |
|--------|-------------|
| `-p, --port <num>` | Specify port (default 3210) |
| `-n, --no-open` | Don't auto-open browser |
| `-d, --trace-dir <path>` | Read trace data from custom directory (default `~/.opencode-trace`) |
| `-k, --api-key <key>` | Require an API key for Viewer requests |

When a key is configured, enter it on the sign-in page. The Viewer uses an HttpOnly session cookie for API requests, live updates and downloads. Sign in again after restarting the server. API clients can send the `X-API-Key` header.

ZIP imports accept up to 64 MiB compressed and 512 MiB expanded. **Rename All** assigns fresh IDs to conflicting sessions and updates links within the imported tree. **Skip All** leaves existing sessions untouched. Check the list of session IDs in the deletion dialog before confirming. If existing parent and child metadata conflict, the Viewer stops deletion.

Deletion previews create a local `.generation` identifier in each session directory. ZIP files exclude it. If a session is recreated or its records change after preview, open a new preview before confirming.

API clients must first POST `{"sessionIds":["id"]}` to `/api/sessions/deletion-plan`. After confirmation, send the returned `plans` array in the JSON body of `POST /api/sessions/:sessionId/delete` or alongside `sessionIds` for `POST /api/sessions/batch-delete`.

If an export or deletion preview reports an unfinished recording, review the listed files. For an old reservation without a process ID, stop all recorders for the session first. **Quarantine and retry** moves the files into `.recovered-*/<session-id>/` in the same trace root. The Viewer retries the export or opens a fresh deletion preview. Deletion still requires a separate confirmation. The preserved files can contain sensitive data and remain on disk after session deletion.

## Features

### Session Management

- Session list (supports tree view)
- Session search and filtering
- Session export/import (ZIP format)
- Session deletion (cascade delete sub-sessions)

### Timeline View

- Request sequence visualization
- Change comparison (added/deleted messages and Blocks)
- Token usage statistics (per request)
- Latency metrics (TTFT, TPOT)

### Record Details

- Complete request/response content
- Block classification (text, thinking, tool_call, image, etc.)
- SSE stream data display
- Error information display

### Trace Control

- Global trace switch
- Session-level trace switch
- Real-time status display

## API Endpoints

Viewer provides RESTful API:

| Endpoint | Description |
|----------|-------------|
| `GET /api/sessions` | List sessions |
| `GET /api/sessions/tree` | Session tree |
| `GET /api/sessions/:id/timeline` | Timeline data |
| `GET /api/sessions/:id/metadata` | Session metadata |
| `GET /api/sessions/:id/records/:rid` | Record details |
| `POST /api/sessions/import` | Import ZIP |
| `POST /api/sessions/:id/export` | Export ZIP |
| `POST /api/sessions/deletion-plan` | Preview the session trees to delete |
| `POST /api/sessions/:id/quarantine` | Preserve unfinished files after reviewing the recovery revision |
| `POST /api/sessions/:id/delete` | Delete a session and its children |
| `POST /api/sessions/batch-delete` | Delete multiple session trees |
| `GET /api/trace/enable` | Enable tracing |
| `GET /api/trace/disable` | Disable tracing |
| `GET /api/trace/status` | Trace status |

## Data Source

Viewer reads from `~/.opencode-trace/` directory by default.

Can specify custom directory via environment variable `OPENCODE_TRACE_DIR`.

## License

MIT
