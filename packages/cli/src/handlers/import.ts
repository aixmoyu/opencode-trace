import { store } from "@opencode-trace/core";
import { existsSync, readFileSync } from "node:fs";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR, parseFlags } from "../utils.js";

const STRATEGIES = ["prompt", "rename", "skip", "overwrite"] as const;
type Strategy = (typeof STRATEGIES)[number];

export async function cmdImport(args: string[]): Promise<void> {
  const { flags, positional } = parseFlags(args);
  const file = positional[0];
  if (!file) {
    console.error(
      "Error: Specify a ZIP export file. Usage: import <file.zip> [--to global|local] [--on-conflict prompt|rename|skip|overwrite]",
    );
    process.exit(1);
  }
  const conflictStrategy =
    flags["on-conflict"] === undefined ? "prompt" : String(flags["on-conflict"]);
  if (!STRATEGIES.includes(conflictStrategy as Strategy)) {
    console.error(
      `Error: Invalid --on-conflict value: ${conflictStrategy}. Valid: ${STRATEGIES.join(", ")}`,
    );
    process.exit(1);
  }
  if (!existsSync(file)) {
    console.error(`Error: File not found: ${file}`);
    process.exit(1);
  }

  const traceDir = flags.to === "local" ? LOCAL_TRACE_DIR : GLOBAL_TRACE_DIR;
  const result = await store.importSessionZip(readFileSync(file), {
    traceDir,
    localDir: LOCAL_TRACE_DIR,
    conflictStrategy: conflictStrategy as Strategy,
  });

  if (result.status === "conflict") {
    console.log("Conflicting sessions (nothing was imported):");
    for (const c of result.conflicts ?? []) {
      console.log(
        `  ${c.sessionId}  existing: ${c.existing.requestCount} requests since ${c.existing.createdAt || "?"}; archive: ${c.importing.requestCount} requests from ${c.importing.createdAt || "?"}`,
      );
    }
    console.log("Re-run with --on-conflict rename|skip|overwrite to resolve.");
    process.exit(1);
  }

  for (const s of result.importedSessions ?? []) {
    const target = s.newId ? ` -> ${s.newId}` : "";
    console.log(`${s.sessionId}${target}  (${s.requestCount} requests, ${s.strategy})`);
  }
  console.log(
    `Imported ${result.importedSessions?.length ?? 0} session${(result.importedSessions?.length ?? 0) === 1 ? "" : "s"}${flags.to === "local" ? " to project storage" : ""}.`,
  );
}
