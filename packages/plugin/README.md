# @opencode-trace/plugin

OpenCode plugin for automatically tracing AI API interactions.

[![npm version](https://img.shields.io/npm/v/@opencode-trace/plugin)](https://www.npmjs.com/package/@opencode-trace/plugin)

## Installation

Install OpenCode plugin:

```bash
# OpenCode 2
opencode plugin add @opencode-trace/plugin

# OpenCode 1
opencode plugin -g @opencode-trace/plugin
```

In `opencode.json`, OpenCode 2 uses `{"plugins":["@opencode-trace/plugin"]}`. OpenCode 1 uses the following configuration.

```json
{
  "plugin": ["@opencode-trace/plugin"]
}
```

## Usage

The plugin records model HTTP exchanges in `~/.opencode-trace/` by default. OpenCode 1 uses fetch interception. OpenCode 2 uses the native session HTTP request and response hooks. The latter covers HTTP and SSE responses and excludes WebSocket traffic and failures before a response arrives.

### Tracing Content

- Complete request (URL, Headers, Body)
- Complete response (Status, Headers, Body)
- SSE stream data (incremental tokens)
- Token usage statistics (input/output)
- Latency metrics (first token latency TTFT, token interval TPOT)
- Error information (failed requests)
- Tool execution time from OpenCode 1 `tool.execute.before/after` or OpenCode 2 `ctx.tool.hook` callbacks. The plugin associates each pair by session and call ID. It records no additional arguments or outputs in the tool spans. Missing pairs have no inferred duration.

### Supported APIs

- OpenAI Chat Completions API
- OpenAI Responses API (new format)
- Anthropic Messages API

### Trace Control

Control tracing via CLI or Viewer:

```bash
# CLI
opencode-trace enable              # Enable global tracing
opencode-trace disable             # Disable global tracing
opencode-trace status              # View status

# Or use Viewer web interface
```

## Configuration

### Environment Variables

| Variable | Description |
|----------|-------------|
| `OPENCODE_TRACE_DIR` | Custom trace directory (default `~/.opencode-trace`) |
| `OPENCODE_TRACE_REDACT` | Whether to redact sensitive information (default `true`) |

### Redaction Rules

The plugin automatically redacts the following sensitive information:

- HTTP Headers: `authorization`, `api-key`, `x-api-key`, etc.
- Stack traces: user paths, IP addresses, ports

Can disable redaction via `OPENCODE_TRACE_REDACT=false`.

## Data Storage

Trace data storage structure:

```
~/.opencode-trace/
├── config.json            # Global state (trace_enabled, current_session)
├── <session-id>/          # Session directory
│   ├── 1.json             # 1st request record
│   ├── 1.sse              # SSE stream data
│   ├── 1.parsed           # Parsed conversation cache
│   ├── 2.json             # 2nd request record
│   ├── tools.ndjson       # Completed OpenTelemetry tool spans, one per line
│   ├── timeline.ndjson    # Summary index (fast viewer reads)
│   └── metadata.json      # Session metadata
```

## Tools

The plugin provides the following OpenCode tools:

| Tool | Description |
|------|-------------|
| `trace_on` | Enable tracing |
| `trace_off` | Disable tracing |
| `trace_status` | View tracing status |

In OpenCode 2.6.7 Code Mode, call `tools.trace_on({})`, `tools.trace_status({})` or `tools.trace_off({})`. These tools control only the current session. Their results are visible to the model.

## Commands and storage

Use `/trace status` to check the effective state. Any enabled scope records. Fresh global and project configurations default to ON. `/trace off -g -l -s` switches off all three scopes for the current session and also changes the shared global and project switches. Resuming can capture history from paused turns in subsequent requests.

Use `/trace on -s -d local` before the first recorded request to store a session in the project's `.opencode-trace` directory. The project switch `-l` alone has no storage preference. `/trace on -g -d local` sets the default for new recordings. Existing recordings remain in their original location. For older sessions with records in both locations, back up both directories separately. The plugin pauses those sessions and combined exports are blocked. Open each directory with `opencode-trace-viewer --trace-dir <path>`.

OpenCode 2 command output uses the transcript description and is filtered out of model context. Mini 2.6.7 hides these descriptions. Wait for `/trace` to appear in slash completion, then run `/trace mini` once in that session. Results appear in a native form. Press Esc to dismiss it or choose Done. Use `/trace mini off` to return to transcript feedback. This display preference lasts until the host stops. In a shell, `opencode-trace status -g -l -s <session-id>` shows all scopes and the effective state.

### Storage and recovery

The first in-flight request reserves the session location. Source records, active reservations and fallback files keep it there. After deletion you can choose a new location before recording again. An old `.storage` file alone has no effect. Only `enable` accepts the CLI storage option. When recording is paused for a session, the plugin also skips new title changes.

If an existing configuration is malformed or lacks a valid `global_trace_enabled`, that scope pauses immediately and reports a configuration error. Other enabled scopes still record. Repair the file and check all three scopes. Fresh configurations still default to ON.

The plugin retries failed writes at startup and periodically. Export waits for you to recover fallback records before creating a ZIP. The Viewer lists unrecovered files in the deletion confirmation. Confirming deletes those files permanently, along with their sessions. If a session or backup changes, review the deletion again.

OpenCode 2 can retry a disconnected request without sending a response hook for the failed attempt. The plugin releases that reservation on cancellation or when the host ends the model execution. A successful retry alone leaves concurrent requests protected. Once response headers arrive, the writer owns the reservation until it finishes.

OpenCode 2.6.7 can finish an execution before a title request returns. At the execution end event, an auxiliary request still awaiting headers stops blocking ZIP export and deletion. A ZIP contains records completed by export time. A late response can still be recorded in the original session. The plugin checks the local `.generation` identifier before resuming that response or writing tool timings, so callbacks from a deleted session cannot write into its replacement.

After a crash, export or preview deletion in the Viewer. It automatically clears reservations left by an exited process when there are no fragments or backups. If a partial write or a legacy empty reservation remains, follow the recovery prompt. Stop all recorders for that session before confirming a reservation with no owner PID. If a matching fallback exists, restart the plugin to recover it first.

## Troubleshooting

### Tracing Not Working

1. Confirm plugin installed: check `opencode.json` configuration
2. Confirm tracing enabled: run `opencode-trace status`
3. Check directory permissions: ensure `~/.opencode-trace` is writable

## License

MIT
