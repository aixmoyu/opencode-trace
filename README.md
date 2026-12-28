# opencode-trace

A tool suite for tracing OpenCode AI interactions, helping debug conversations, analyze costs, and replay history.

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![npm version](https://img.shields.io/npm/v/@opencode-trace/core)](https://www.npmjs.com/package/@opencode-trace/core)

## Demo

![Demo](assets/demo.jpg)

## About

opencode-trace records model HTTP exchanges in OpenCode 1 and 2. Inspect the request, response, token usage and timing in the viewer or export traces for analysis.

- **Plugin mode**: Automatic tracing, no manual operation required
- **Web Viewer**: Visualize conversation history, token statistics, timeline
- **CLI tool**: Command-line management, export, query

## Features

- Automatically intercepts HTTP requests, records complete API interactions
- Supports OpenAI Chat Completions, Responses API, Anthropic Messages API
- Real-time Web Viewer for conversation history and statistics
- Supports session parent-child relationships (Task tool creates sub-sessions)
- Export/import ZIP format for easy migration and backup
- File-based storage with a rebuildable timeline and parsed cache
- OpenTelemetry GenAI export in OTLP/HTTP JSON format

## Quick Start

Run `opencode --version` first. Choose **one** installation method for your version.

- **OpenCode 2** users with `plugin add` can run the commands below in a terminal.
- For **OpenCode 1** or a CLI without `plugin add`, follow [Plugin configuration](#plugin-configuration) below. If you use OpenCode 1.1.48, upgrade first.

```bash
# OpenCode 2
opencode plugin add @opencode-trace/plugin
opencode plugin list
```

Open a new OpenCode session and run `/trace status`. In Mini, run `/trace mini` first to display command results. Fresh configurations record full requests and replies by default, so use a non-sensitive test prompt.

Start the Viewer in a separate terminal and open [the local timeline](http://127.0.0.1:3210/).

```bash
npx -y @opencode-trace/viewer@latest
```

## Installation

### Plugin configuration

If `opencode plugin` prints general help or the command is missing, configure the npm package in `opencode.json`. OpenCode installs the package when it loads the configuration. You do not need a global npm install for the plugin.

Use the project root's `opencode.json` for one project. For all projects, edit the user configuration at `~/.config/opencode/opencode.json` (in PowerShell, `$HOME\.config\opencode\opencode.json`). If you already use `opencode.jsonc`, edit that file. Keep your other settings and append the package to the existing array only once.

| OpenCode version | Configuration for a new file |
| --- | --- |
| [OpenCode 2](https://opencode.ai/docs/plugins/) | `{"plugins":["@opencode-trace/plugin"]}` |
| [OpenCode 1](https://opencode.ai/v1/docs/plugins/) with server plugin modules | `{"plugin":["@opencode-trace/plugin"]}` |

**Older OpenCode 1 releases.** [1.1.48](https://github.com/anomalyco/opencode/blob/v1.1.48/packages/opencode/src/plugin/index.ts#L79-L88) expects each export to be a function. This package exports a module with a `server` hook. Upgrade to a release that supports that format, such as [1.18.11](https://github.com/anomalyco/opencode/blob/v1.18.11/packages/opencode/src/plugin/index.ts#L109-L121), or use OpenCode 2.

After editing the file, restart OpenCode. If the OpenCode 2 background service still uses an old plugin, let active tasks finish and run `opencode service restart`.

To test a source checkout, run `npm ci` and `npm run build`. In OpenCode 2, replace the package name with the absolute path to the built `packages/plugin` directory. Use `npm run viewer -- --no-open` to start the local viewer.

Both hosts support `/trace`, `trace_on`, `trace_off` and `trace_status`. V2 uses the session ID and request kind supplied by the host. It captures HTTP responses including SSE and HTTP errors. WebSocket frames and transport failures that never reach the response hook are outside this capture path. See the [OpenCode plugin migration guide](https://opencode.ai/docs/build/plugins/migrate-v1).

### CLI (Optional)

```bash
# Global install
npm install -g @opencode-trace/cli

# Or use npx (no installation required)
npx @opencode-trace/cli <command>
```

### Viewer (Optional)

```bash
# Global install
npm install -g @opencode-trace/viewer

# Or use npx (no installation required)
npx @opencode-trace/viewer
```

## Usage

### Trace Control (Slash Commands)

In OpenCode, use `/trace` commands to control recording. These are **user-facing slash commands**:

```bash
/trace on                     # Enable globally (default)
/trace on -g                  # Enable globally
/trace on -l                  # Enable locally (this project folder)
/trace on -s                  # Enable for current session only
/trace on -g -l               # Enable global + local
/trace on -d local            # Enable globally, save to local directory
/trace on -s -d local         # Enable session, save locally

/trace off                    # Disable globally
/trace off -l                 # Disable locally
/trace off -s                 # Disable for current session
/trace off -g -l -s           # Disable all scopes

/trace status                 # Show all scope statuses
/trace help                   # Show help
```

A session keeps its storage location after the first recording. Use `-d` with global or session scope before recording. The global default applies to new sessions. Start the Viewer or CLI from the project directory to include its local traces. If older records are split across both locations, back up both directories separately. See [plugin commands and storage](packages/plugin/README.md#commands-and-storage) for recovery. In OpenCode Mini, run `/trace mini` once per session to show command results.

### Trace Control (Agent Tools)

The plugin registers three tools for AI agents to control tracing programmatically.
Agent tools only operate at the **session** level:

| Tool | Description | Parameters |
|------|-------------|------------|
| `trace_on` | Enable trace recording for current session | (none) |
| `trace_off` | Disable trace recording for current session | (none) |
| `trace_status` | Show current trace status | (none) |

### Scope & Storage Model

**Scope** controls *whether* tracing is enabled. Three independent scopes:

| Scope | Config Location | Description |
|-------|----------------|-------------|
| `global` | `~/.opencode-trace/config.json` | All projects, all sessions |
| `local` | `<project>/.opencode-trace/config.json` | This project folder only |
| `session` | Session metadata | Current session only |

**Enable resolution** (largest scope wins):
```
global ON  →  tracing is ON (regardless of local/session)
global OFF →  check local
  local ON  →  tracing is ON
  local OFF →  check session
    session ON  →  tracing is ON
    session OFF →  tracing is OFF
```

**Storage** controls *where* traces are saved:

| Storage | Path | Description |
|---------|------|-------------|
| `global` | `~/.opencode-trace/` | User home directory (default) |
| `local` | `<project>/.opencode-trace/` | Project directory |

**Storage resolution**
```
recorded session → keep its original directory, pause if split across both
session has preference  →  use session preference
session has no preference →  use global preference (default: global)
```

### CLI Commands

```bash
# Trace control
opencode-trace enable                    # Enable global tracing
opencode-trace enable -g                 # Enable global tracing
opencode-trace enable -l                 # Enable local tracing
opencode-trace enable -s <id>            # Enable tracing for specific session
opencode-trace enable -g -l              # Enable global + local
opencode-trace enable -d local           # Enable globally, save locally
opencode-trace disable                   # Disable global tracing
opencode-trace disable -l                # Disable local tracing
opencode-trace disable -s <id>           # Disable tracing for specific session
opencode-trace disable -g -l -s <id>     # Disable all scopes
opencode-trace status                    # View global tracing status
opencode-trace status -g -l -s <id>      # View all scope statuses

# Session management
opencode-trace list                # List all sessions

# Data viewing
opencode-trace show <id> metadata                    # Show session metadata
opencode-trace show <id> conversation                # Show last conversation
opencode-trace show <id> conversation -r 1:3         # Show conversation for requests 1-3
opencode-trace show <id> conversation --format xml   # XML format output
opencode-trace show <id> changes                     # Show all request changes
opencode-trace show <id> changes -r 1:5              # Show changes for requests 1-5

# Data export
opencode-trace export <id> -t otlp -o ./session.otlp.json
opencode-trace export <id> -t raw -o ./output        # Export ZIP
opencode-trace export <id> -t conversation -o ./out  # Export conversation JSON
opencode-trace export <id> -t changes -o ./out       # Export changes JSON
opencode-trace export <id> -t metadata -o ./out      # Export metadata
opencode-trace export <id> -t conversation --format xml -o ./out  # XML format
opencode-trace export <id> -t conversation --collapse sys,tool,msgs  # Collapse output

# Start Viewer
opencode-trace viewer              # Start Web Viewer
opencode-trace viewer --port 8080  # Specify port
opencode-trace viewer --no-open    # Don't auto-open browser
```

### Web Viewer

Start Viewer standalone:

```bash
npx @opencode-trace/viewer
# Or (if globally installed)
opencode-trace-viewer
# Or (via CLI)
opencode-trace viewer
```

Viewer features:
- Session list (supports tree view)
- Turn groups, a clickable time overview, search and filters for thinking, tools, compaction, errors and removals
- A side-by-side inspector for the current input, assistant output, tool arguments, matching results, context changes and raw HTTP
- Token usage statistics (total tokens, input/output)
- Latency metrics (TTFT, TPOT)
- Export/import ZIP
- Enable/disable tracing

### Reading and exporting traces

The overview has three lanes for input, model and tools. **Active** is the default. Model and tool bars are proportional to recorded duration, with idle gaps removed and concurrent requests kept in place. **Elapsed** includes the gaps. **Events** gives every recorded event equal width (E1, E2, …) and is the fallback when no measurable request durations are available. In timed views, overlapping model requests and tools use separate rows and share the same time axis. Active requires a positive duration. Elapsed remains available for point events at distinct times. A tool bar measures the interval between OpenCode execution hooks, which can include host overhead. Result markers show when the next HTTP input contained the result. Calls without a matching hook pair (including old HTTP-only recordings) remain point markers. The muted part of a model bar shows time to the first stream chunk when recorded in the index.

**Wall Time** spans the earliest measured start through the last HTTP response or matched tool completion, including idle gaps. **Request Time** sums HTTP durations only.

Click a mark to reveal the matching row, drag to filter to intersecting requests and right-drag to pan. Scroll through stacked rows or use Ctrl-scroll to zoom. An Active range within a single bar follows that bar when late tool timings shift its position. Right-click to clear the range or use **Fit** to reset. Use **Turns** and **Calls** to fold rows. Long lists open at the latest request. Scroll up to pause following and choose **Latest** to resume.

Select an event or use the arrow keys in the list. Click the green and red change counts to inspect the added and removed blocks. **Summary** shows the latest input and generated output separately from replayed history. Tool results appear with their calls when a later request includes the matching call ID. **Changes** compares complete blocks with the previous exchange, including duplicate messages and replaced tool schemas. **Request** and **Response** expose the recorded HTTP payloads. **GenAI** shows the structured OpenTelemetry attributes.

Use **OTLP JSON** or `opencode-trace export <id> -t otlp -o session.otlp.json` for a local [OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/) trace. Each session has an internal parent span over the selected range and one client span per HTTP exchange. Matched tools add internal `execute_tool` spans. Code Mode subcalls link to their enclosing `execute` when exactly one wrapper is active for that message. The exporter uses [OpenTelemetry GenAI conventions](https://github.com/open-telemetry/semantic-conventions-genai) with JSON-encoded structured span attributes. These include system instructions, tool definitions, input and output messages, reasoning, calls and results. Only provider-returned reasoning is available. No tool duration is inferred from request gaps.

The viewer and CLI derive these representations from existing files. No migration or background upload is required. OTLP excludes headers and URL queries. **Prompts, reasoning, tool data and outputs may contain secrets. Review files before sharing.** ZIP remains the lossless backup and import format.

The reading experience draws on [DeepSeek Harness Trajectory](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/client/ui-trajectory). DSH persists its own [versioned session events](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/session/session-format) and has an [OpenTelemetry logs adapter](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/session/session-telemetry-otel). This project's OTLP traces are for trace consumers. They cannot be replayed as DSH session files.

### Data Storage

Tracing data is stored in two possible locations:

**Global directory** (`~/.opencode-trace/`):
```
~/.opencode-trace/
├── config.json              # Global state (scope enable, storage preference)
├── <session-id>/            # Session directory
│   ├── 1.json               # 1st request record
│   ├── 1.sse                # SSE stream data (if any)
│   ├── 2.json               # 2nd request record
│   ├── metadata.json        # Session metadata (title, parent-child, trace_enabled, storage_preference)
```

**Local directory** (`<project>/.opencode-trace/`):
```
<project>/.opencode-trace/
├── config.json              # Local state (scope enable)
├── <session-id>/            # Session directory (same structure as global)
```

### API Usage (Development Integration)

```typescript
import {
  store,    // Data persistence (listSessions, exportSessionZip)
  parse,    // AI Provider parsing (detectAndParse)
  query,    // Query building (buildSessionTimeline)
  record,   // Recording control (enable, disable, scope, storage)
  state,    // State management (StateManager)
  format,   // Format export (formatAsXML)
  schemas,  // Zod Schema (TraceRecordSchema)
} from '@opencode-trace/core';

// List sessions
const sessions = store.listSessions();

// Parse record
const parsed = parse.detectAndParse(record);

// Build timeline
const timeline = query.buildSessionTimeline(sessionId, parsedRecords);
```

## Architecture

```
packages/
├── core/        # Core functionality (parse, store, query, record, state, format)
├── cli/         # Command-line tool (bin: opencode-trace)
├── plugin/      # OpenCode plugin (intercepts fetch)
├── viewer/      # Web Viewer (bin: opencode-trace-viewer)
```

Core data flow:

```
HTTP Request → Plugin intercepts → Core-Parse parses → Core-Store stores → Core-Query queries → Viewer/CLI displays
```

## Packages

| Package | Description | Bin |
|---------|-------------|-----|
| [@opencode-trace/core](packages/core) | Core functionality: parsing, storage, query | - |
| [@opencode-trace/cli](packages/cli) | Command-line tool | `opencode-trace` |
| [@opencode-trace/plugin](packages/plugin) | OpenCode plugin | - |
| [@opencode-trace/viewer](packages/viewer) | Web viewer | `opencode-trace-viewer` |

## Development

```bash
# Clone project
git clone https://github.com/aixmoyu/opencode-trace.git
cd opencode-trace

# Install locked dependencies, then build and test all four workspaces
npm ci
npm test

# Check Vue templates, frontend TypeScript and component tests
npm run lint

# Linux, Node 24 and OpenCode 2.6.7 on PATH, after the build
npm run test:st

# Development mode (Watch + Viewer)
npm run dev
```

The system test installs the four local npm tarballs in a temporary directory.
It runs OpenCode with an isolated home and a loopback model that asks it to
read a test file, then compares the CLI and Viewer OTLP exports. Installing
dependencies may need network access. The model requires no API key.

Pull requests run the workspace suites on Linux and Windows. Linux also checks
the frontend and runs the installed-package test. The release workflow runs
the same checks on `main` before creating a version PR or publishing.

## Contributing

Contributions welcome! Please submit Issues or Pull Requests.

Issue feedback: https://github.com/aixmoyu/opencode-trace/issues

## License

MIT License. See [LICENSE](LICENSE) for details.
