import { store } from "@opencode-trace/core";
import { createInterface } from "node:readline";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR, parseFlags, formatBytes } from "../utils.js";

export async function cmdMigrate(args: string[]): Promise<void> {
  const { flags, positional } = parseFlags(args);
  const id = positional[0];
  if (!id) {
    console.error(
      "Error: Specify a session ID. Usage: migrate <session-id> --to global|local [--dry-run] [--yes]",
    );
    process.exit(1);
  }
  const target = flags.to;
  if (target !== "global" && target !== "local") {
    console.error("Error: Specify the destination with --to global or --to local.");
    process.exit(1);
  }
  const options = { globalDir: GLOBAL_TRACE_DIR, localDir: LOCAL_TRACE_DIR };

  let plan;
  try {
    plan = store.planMigration(id, target, options);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  const from = target === "local" ? "global" : "project";
  console.log(
    `${plan.sessionId}: ${plan.moves.length} file${plan.moves.length === 1 ? "" : "s"} from ${from} storage -> ${target}`,
  );
  for (const { name, size } of plan.moves) {
    console.log(`  ${name}  (${formatBytes(size)})`);
  }

  if (flags["dry-run"]) {
    console.log("Dry run: nothing was moved.");
    return;
  }
  if (!flags.yes) {
    if (!process.stdin.isTTY) {
      console.error("Refusing to move records without --yes when stdin is not a terminal.");
      process.exit(1);
    }
    const answer = await prompt("Move these records? [y/N] ");
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Cancelled.");
      return;
    }
  }

  try {
    const result = await store.migrateSession(id, target, options);
    console.log(
      `Merged ${result.moved.length} file${result.moved.length === 1 ? "" : "s"} into ${target} storage (${formatBytes(result.bytes)}).`,
    );
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }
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
