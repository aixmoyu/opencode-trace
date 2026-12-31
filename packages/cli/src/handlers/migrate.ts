import { store } from "@opencode-trace/core";
import { createInterface } from "node:readline";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR, strictFlags, formatBytes } from "../utils.js";

const USAGE = "Usage: migrate <session-id> --to global|local [--dry-run] [--yes]";
const OPTIONS = {
  value: ["to"],
  choices: { to: ["global", "local"] },
  boolean: ["dry-run", "yes"],
  aliases: { y: "yes" },
  positional: true,
  usage: USAGE,
};

export async function cmdMigrate(args: string[]): Promise<void> {
  const { flags, positional } = strictFlags(args, OPTIONS);
  const id = positional[0];
  if (!id) {
    console.error(`Error: Specify a session ID. ${USAGE}`);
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
  printMetadataMerge(plan.metadata, from, target);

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

function printMetadataMerge(
  metadata: {
    carried: string[];
    conflicts: { field: string; source: unknown; target: unknown; kept: "source" | "target" }[];
  },
  from: string,
  target: string,
): void {
  if (metadata.carried.length > 0) {
    console.log(
      `Metadata: carrying ${metadata.carried.join(", ")} from ${from} storage into the merged session.`,
    );
  }
  for (const { field, source, target: targetValue, kept } of metadata.conflicts) {
    const winner = kept === "source" ? from : target;
    console.log(
      `Metadata conflict: ${field} is ${JSON.stringify(source)} in ${from} storage and ${JSON.stringify(targetValue)} in ${target} storage; keeping the ${winner} value.`,
    );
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
