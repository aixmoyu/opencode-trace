#!/usr/bin/env node
import { cmdEnable } from "./handlers/enable.js";
import { cmdDisable } from "./handlers/disable.js";
import { cmdStatus } from "./handlers/status.js";
import { cmdList } from "./handlers/list.js";
import { cmdShow } from "./handlers/show.js";
import { cmdExport } from "./handlers/export.js";
import { cmdViewer } from "./handlers/viewer.js";
import { cmdPrune } from "./handlers/prune.js";
import { cmdDelete } from "./handlers/delete.js";
import { cmdImport } from "./handlers/import.js";
import { cmdMigrate } from "./handlers/migrate.js";
import { VERSION } from "./version.js";

function help(): void {
  console.log(`opencode-trace - CLI for managing opencode trace data

Usage:
  opencode-trace <command> [options]

Commands:
  enable [-g] [-l] [-s <id>] [-d global|local]
                                  Enable trace recording
                                  -g, --global: enable global scope (default)
                                  -l, --local:  enable local scope
                                  -s, --session <id>: enable session scope
                                  -d, --dir <global|local>: storage location
  disable [-g] [-l] [-s <id>]     Disable trace recording
                                  -g, --global: disable global scope (default)
                                  -l, --local:  disable local scope
                                  -s, --session <id>: disable session scope
  status [-g] [-l] [-s <id>]      Show trace status
                                  -g, --global: show global scope (default)
                                  -l, --local:  show local scope
                                  -s, --session <id>: show session scope
  list                            List all sessions
                                  Shows: session-id, title, created, updated
  show <session-id> metadata      Show session metadata
  show <session-id> conversation [-r <range>] [--format json/xml] [--compact]
                                  Show conversation (last request by default)
                                  -r: request range, e.g., "1:3" means [1,3)
                                      if single number like "1", means [1,last]
                                      returns {req_id: conversation, ...}
  show <session-id> changes [-r <range>] [--format json/xml] [--compact]
                                  Show changes (all requests by default)
                                  -r: request range, e.g., "1:3" means [1,3)
                                      returns {req_id: delta, ...}
  export <session-id> -t <type> -o <path> [-r <range>] [--format json/xml]
                                  [--collapse sys,tool,msgs]
                                  [--collapse-blocks <types>]
                                  Export session data to folder
                                  -t: metadata/conversation/changes/raw/otlp
                                      otlp: export OpenTelemetry GenAI spans as JSON
                                      raw: export original data as ZIP
                                  -o: output folder path for conversation/changes, file path otherwise
                                  -r: request range (not for raw)
                                  --collapse: top-level collapse (sys,tool,msgs)
                                  --collapse-blocks: block types (text,thinking,td,tc,tr,image,other)
  viewer [options]                Start web viewer
                                  Options: --port <num>, --no-open
  prune --older-than <dur> [--keep-last <n>] [--dry-run] [--yes]
                                   Delete old sessions to reclaim disk space
                                   --older-than: age threshold, e.g. 30d, 12h, 2w
                                   --keep-last: always keep the N most recent sessions
                                   --dry-run: only show what would be deleted
                                   --yes: skip the confirmation prompt
  delete <session-id>... [--yes]  Delete sessions and their sub-sessions
  import <file.zip>... [--to global|local] [--on-conflict prompt|rename|skip|overwrite]
                                   Restore a ZIP exported by \`export\` or the viewer
                                   --on-conflict prompt: report conflicts and import nothing (default)
  migrate <session-id> --to global|local [--dry-run] [--yes]
                   Merge records split between global and project storage
                   --to: which storage keeps the merged session
                   --dry-run: only show what would be moved
                   --yes: skip the confirmation prompt
  help                            Show this help message
 `);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command) {
    console.error("Usage: opencode-trace <command> [options]");
    console.error(
      "Commands: enable, disable, status, list, show, export, prune, delete, import, migrate",
    );
    process.exit(1);
  }

  if (command === "--version" || command === "-v") {
    console.log(`@opencode-trace/cli ${VERSION}`);
    process.exit(0);
  }

  if (command === "--help" || command === "-h") {
    help();
    process.exit(0);
  }

  const handlerArgs = args.slice(1);

  switch (command) {
    case "enable":
      await cmdEnable(handlerArgs);
      break;
    case "disable":
      await cmdDisable(handlerArgs);
      break;
    case "status":
      await cmdStatus(handlerArgs);
      break;
    case "list":
      cmdList(handlerArgs);
      break;
    case "show":
      await cmdShow(handlerArgs);
      break;
    case "export":
      await cmdExport(handlerArgs);
      break;
    case "viewer":
      await cmdViewer(handlerArgs);
      break;
    case "prune":
      await cmdPrune(handlerArgs);
      break;
    case "delete":
      await cmdDelete(handlerArgs);
      break;
    case "import":
      await cmdImport(handlerArgs);
      break;
    case "migrate":
      await cmdMigrate(handlerArgs);
      break;
    case "help":
      help();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
