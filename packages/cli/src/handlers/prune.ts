import { store } from "@opencode-trace/core";
import { createInterface } from "node:readline";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR, parseDuration, formatBytes } from "../utils.js";

// Every option this command understands. Anything else on the command line is
// a mistake (or a feature this build does not implement) and must stop the run
// before anything is planned or deleted.
const USAGE = "Usage: prune --older-than <duration> [--keep-last <n>] [--dry-run] [--yes]";
const VALUE_FLAGS = new Set(["older-than", "keep-last"]);
const BOOLEAN_FLAGS = new Set(["dry-run", "yes"]);

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") ? (eq === -1 ? arg.slice(2) : arg.slice(2, eq)) : arg;
    if (arg === "-y" || arg === "--yes") {
      flags.yes = true;
    } else if (arg.startsWith("--")) {
      if (!VALUE_FLAGS.has(name) && !BOOLEAN_FLAGS.has(name)) {
        throw new Error(`Unknown option: ${arg}. ${USAGE}`);
      }
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
        continue;
      }
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`Missing value for --${name}. ${USAGE}`);
      }
      flags[name] = value;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length) {
    throw new Error(
      `Unexpected argument${positional.length === 1 ? "" : "s"}: ${positional.join(" ")}. ${USAGE}`,
    );
  }
  return flags;
}

export async function cmdPrune(args: string[]): Promise<void> {
  let flags: Record<string, string | boolean>;
  try {
    flags = parseArgs(args);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  let olderThan: number | undefined;
  if (flags["older-than"] !== undefined) {
    try {
      olderThan = Date.now() - parseDuration(String(flags["older-than"]));
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  let keepLast: number | undefined;
  if (flags["keep-last"] !== undefined) {
    // `Number("")` and `Number(" ")` are 0, and a bare 0 would read as the
    // explicit request to keep nothing. Only digits may name a count.
    const raw = String(flags["keep-last"]);
    keepLast = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(keepLast)) {
      console.error(`Error: Invalid --keep-last value: ${raw}. Expected a non-negative integer.`);
      process.exit(1);
    }
  }

  const criteria = { olderThan, keepLast };
  try {
    store.validatePruneCriteria(criteria);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  const options = { globalDir: GLOBAL_TRACE_DIR, localDir: LOCAL_TRACE_DIR };
  const plan = await store.planPrune(criteria, options);
  try {
    store.assertPruneKeepsSomething(plan, criteria);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  if (plan.skipped.length) {
    for (const { id, reason } of plan.skipped) {
      console.log(`skipped  ${id}  (${reason})`);
    }
  }
  if (!plan.entries.length) {
    console.log(`Nothing to prune (${plan.total} session${plan.total === 1 ? "" : "s"} checked).`);
    return;
  }

  // One line per tree, sized by every member it removes.
  let bytes = 0;
  let members = 0;
  for (const entry of plan.entries) {
    const size = entry.members.reduce(
      (sum, m) => sum + store.estimateSessionBytes(m.traceDir, m.id),
      0,
    );
    bytes += size;
    members += entry.members.length;
    const tree =
      entry.members.length > 1
        ? `  [+${entry.members.length - 1} sub-session${entry.members.length === 2 ? "" : "s"}]`
        : "";
    console.log(
      `${entry.id}${tree}  last:${entry.updatedAt ?? "?"}  (${formatBytes(size)}, ${entry.reason})`,
    );
  }
  console.log(
    `${plan.entries.length} session${plan.entries.length === 1 ? "" : "s"} to delete (${members} session${members === 1 ? "" : "s"} in total), ${formatBytes(bytes)} total.`,
  );

  if (flags["dry-run"]) {
    console.log("Dry run: nothing was deleted.");
    return;
  }

  if (!flags.yes) {
    if (!process.stdin.isTTY) {
      console.error("Refusing to delete without --yes when stdin is not a terminal.");
      process.exit(1);
    }
    const answer = await prompt("Delete these sessions? [y/N] ");
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Cancelled.");
      return;
    }
  }

  const result = await store.pruneSessions(plan, options);
  for (const { sessionId, error } of result.errors) {
    console.error(`failed   ${sessionId}  (${error})`);
  }
  console.log(
    `Deleted ${result.deleted.length} session${result.deleted.length === 1 ? "" : "s"}${result.errors.length ? `, ${result.errors.length} failed` : ""}.`,
  );
  if (result.errors.length) process.exit(1);
}

function prompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}
