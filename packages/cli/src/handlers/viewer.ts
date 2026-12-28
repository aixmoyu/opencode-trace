import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);

export async function cmdViewer(args: string[]): Promise<void> {
  let viewerPath: string;
  try {
    const manifest = require.resolve("@opencode-trace/viewer/package.json");
    viewerPath = resolve(dirname(manifest), require(manifest).bin["opencode-trace-viewer"]);
  } catch {
    throw new Error("Install @opencode-trace/viewer alongside @opencode-trace/cli to use this command.");
  }

  const child = spawn(process.execPath, [viewerPath, ...args], { stdio: "inherit" });

  child.on("error", (err) => {
    console.error(`Failed to spawn viewer: ${err.message}`);
    process.exit(1);
  });

  child.on("exit", (code) => {
    process.exit(code ?? 0);
  });
}
