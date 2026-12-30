import { store } from "@opencode-trace/core";
import { createInterface } from "node:readline";
import {
  GLOBAL_TRACE_DIR,
  LOCAL_TRACE_DIR,
  parseDuration,
  parseFlags,
  formatBytes,
} from "../utils.js";

export async function cmdPrune(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);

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
    keepLast = Number(flags["keep-last"]);
    if (!Number.isInteger(keepLast) || keepLast < 0) {
      console.error(
        `Error: Invalid --keep-last value: ${flags["keep-last"]}. Expected a non-negative integer.`,
      );
      process.exit(1);
    }
  }

  try {
    store.validatePruneCriteria({ olderThan, keepLast });
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  const options = { globalDir: GLOBAL_TRACE_DIR, localDir: LOCAL_TRACE_DIR };
  const plan = await store.planPrune({ olderThan, keepLast }, options);

  if (plan.skipped.length) {
    for (const { id, reason } of plan.skipped) {
      console.log(`skipped  ${id}  (${reason})`);
    }
  }
  if (!plan.entries.length) {
    console.log(`Nothing to prune (${plan.total} session${plan.total === 1 ? "" : "s"} checked).`);
    return;
  }

  let bytes = 0;
  for (const entry of plan.entries) {
    const size = store.estimateSessionBytes(entry.traceDir, entry.id);
    bytes += size;
    console.log(
      `${entry.id}  last:${entry.updatedAt ?? "?"}  (${formatBytes(size)}, ${entry.reason})`,
    );
  }
  console.log(
    `${plan.entries.length} session${plan.entries.length === 1 ? "" : "s"} to delete, ${formatBytes(bytes)} total.`,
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
