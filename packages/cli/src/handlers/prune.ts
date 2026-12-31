import { store } from "@opencode-trace/core";
import { createInterface } from "node:readline";
import {
  GLOBAL_TRACE_DIR,
  LOCAL_TRACE_DIR,
  strictFlags,
  parseDuration,
  formatBytes,
} from "../utils.js";

const USAGE = "Usage: prune --older-than <duration> [--keep-last <n>] [--dry-run] [--yes]";
const OPTIONS = {
  value: ["older-than", "keep-last"],
  boolean: ["dry-run", "yes"],
  aliases: { y: "yes" },
  positional: false,
  usage: USAGE,
};

export async function cmdPrune(args: string[]): Promise<void> {
  const { flags } = strictFlags(args, OPTIONS);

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
