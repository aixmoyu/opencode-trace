import { store } from "@opencode-trace/core";
import { createInterface } from "node:readline";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR, findSessionTraceDir, parseFlags } from "../utils.js";

const CONFIRM_QUESTION = "Delete these sessions? [y/N] ";

export async function cmdDelete(args: string[]): Promise<void> {
  const { flags, positional } = parseFlags(args);
  const ids = [...new Set(positional)];
  if (!ids.length) {
    console.error("Error: Specify at least one session ID. Usage: delete <session-id>... [--yes]");
    process.exit(1);
  }
  for (const id of ids) {
    if (!store.isSessionId(id)) {
      console.error(`Error: Invalid session ID format: ${id}`);
      process.exit(1);
    }
  }

  const bothDirs = { globalDir: GLOBAL_TRACE_DIR, localDir: LOCAL_TRACE_DIR };
  const plans: { id: string; traceDir: string; options: store.DeletionOptions }[] = [];
  for (const id of ids) {
    let traceDir: string | null;
    try {
      traceDir = findSessionTraceDir(id);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
    if (!traceDir) {
      console.error(`Error: Session not found: ${id}`);
      process.exit(1);
    }
    try {
      const members = await store.lockedSessionMembers(id, { ...bothDirs, traceDir }, "delete");
      plans.push({
        id,
        traceDir,
        options: {
          ...bothDirs,
          traceDir,
          expectedIds: members.map((m) => m.id),
          expectedRevisions: members.map((m) => m.revision ?? ""),
          expectedDirs: members.map((m) => m.traceDir),
          expectedBackups: members.flatMap((m) => m.backups),
        },
      });
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  for (const plan of plans) {
    const scope = plan.traceDir === LOCAL_TRACE_DIR ? "project" : "global";
    console.log(
      `${plan.id}  (${scope}, ${plan.options.expectedIds!.length} session${plan.options.expectedIds!.length === 1 ? "" : "s"} in tree)`,
    );
  }

  if (!flags.yes) {
    if (!process.stdin.isTTY) {
      console.error("Refusing to delete without --yes when stdin is not a terminal.");
      process.exit(1);
    }
    const answer = await prompt(CONFIRM_QUESTION);
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Cancelled.");
      return;
    }
  }

  let deleted = 0;
  let failed = 0;
  for (const plan of plans) {
    try {
      await store.deleteSession(plan.id, plan.options);
      console.log(`deleted ${plan.id}`);
      deleted++;
    } catch (err) {
      console.error(`failed  ${plan.id}: ${(err as Error).message}`);
      failed++;
    }
  }

  console.log(
    `Deleted ${deleted} session${deleted === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}.`,
  );
  if (failed) process.exit(1);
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
