import { store } from "@opencode-trace/core";
import { existsSync, readFileSync } from "node:fs";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR, parseFlags } from "../utils.js";

const STRATEGIES = ["prompt", "rename", "skip", "overwrite"] as const;
type Strategy = (typeof STRATEGIES)[number];

const VALUE_OPTIONS = new Set(["--to", "--on-conflict"]);
const BOOLEAN_OPTIONS = new Set(["--dry-run"]);
const USAGE =
  "Usage: import <file.zip>... [--to global|local] [--on-conflict prompt|rename|skip|overwrite] [--dry-run]";

function isStrategy(value: string): value is Strategy {
  return (STRATEGIES as readonly string[]).includes(value);
}

// Files are independent: each one is imported in order and a file that fails
// or reports conflicts does not stop the others. The exit status is 1 when
// any file did not import cleanly.
export async function cmdImport(args: string[]): Promise<void> {
  // parseFlags silently drops options it does not know, so a mistyped option
  // would turn its value into a file name. Refuse anything import does not take.
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (VALUE_OPTIONS.has(arg)) {
      if (++i === args.length) {
        console.error(`Error: Missing value for ${arg}. ${USAGE}`);
        process.exit(1);
      }
    } else if (arg.startsWith("-") && !BOOLEAN_OPTIONS.has(arg)) {
      console.error(`Error: Unknown option: ${arg}. ${USAGE}`);
      process.exit(1);
    }
  }

  const { flags, positional } = parseFlags(args);
  const files = [...new Set(positional)];
  if (!files.length) {
    console.error(`Error: Specify at least one ZIP export file. ${USAGE}`);
    process.exit(1);
  }
  const conflictStrategy =
    flags["on-conflict"] === undefined ? "prompt" : String(flags["on-conflict"]);
  if (!isStrategy(conflictStrategy)) {
    console.error(
      `Error: Invalid --on-conflict value: ${conflictStrategy}. Valid: ${STRATEGIES.join(", ")}`,
    );
    process.exit(1);
  }

  const toLocal = flags.to === "local";
  const dryRun = flags["dry-run"] === true;
  // The other storage always takes part: a session there counts as a conflict
  // and is locked, whichever direction the import goes.
  const traceDir = toLocal ? LOCAL_TRACE_DIR : GLOBAL_TRACE_DIR;
  const otherDir = toLocal ? GLOBAL_TRACE_DIR : LOCAL_TRACE_DIR;

  let imported = 0;
  let failed = 0;
  let conflicted = 0;
  for (const file of files) {
    if (files.length > 1) console.log(`${file}:`);
    if (!existsSync(file)) {
      console.error(`Error: File not found: ${file}`);
      failed++;
      continue;
    }
    let result: store.ImportResult;
    try {
      result = await store.importSessionZip(readFileSync(file), {
        traceDir,
        otherDir,
        conflictStrategy,
        dryRun,
      });
    } catch (err) {
      console.error(`Error: ${file}: ${(err as Error).message}`);
      failed++;
      continue;
    }
    if (result.status === "conflict") {
      console.log("Conflicting sessions (nothing was imported):");
      for (const c of result.conflicts ?? []) {
        console.log(
          `  ${c.sessionId}  existing: ${c.existing.requestCount} requests since ${c.existing.createdAt || "?"}; archive: ${c.importing.requestCount} requests from ${c.importing.createdAt || "?"}`,
        );
      }
      console.log("Re-run with --on-conflict rename|skip|overwrite to resolve.");
      conflicted++;
      continue;
    }

    for (const s of result.importedSessions ?? []) {
      const target = s.newId ? ` -> ${s.newId}` : "";
      console.log(`${s.sessionId}${target}  (${s.requestCount} requests, ${s.strategy})`);
    }
    imported += result.importedSessions?.length ?? 0;
    const count = result.importedSessions?.length ?? 0;
    if (dryRun) {
      console.log(
        `Would import ${count} session${count === 1 ? "" : "s"}${toLocal ? " to project storage" : ""}. Dry run: nothing was imported.`,
      );
      continue;
    }
    console.log(
      `Imported ${count} session${count === 1 ? "" : "s"}${toLocal ? " to project storage" : ""}.`,
    );
  }

  if (files.length > 1) {
    const clean = files.length - failed - conflicted;
    const scope = clean === files.length ? "" : ` of ${files.length}`;
    const s = (n: number) => (n === 1 ? "" : "s");
    const verb = dryRun ? "Would import" : "Imported";
    const problems = [
      failed ? `${failed} file${s(failed)} failed` : "",
      conflicted ? `${conflicted} file${s(conflicted)} reported conflicts` : "",
    ]
      .filter(Boolean)
      .join(", ");
    console.log(
      `${verb} ${imported} session${s(imported)} from ${clean}${scope} file${s(files.length)}${toLocal ? " to project storage" : ""}.${problems ? ` ${problems}.` : ""}`,
    );
  }
  if (failed || conflicted) process.exit(1);
}
