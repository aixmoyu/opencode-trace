import { record, store } from "@opencode-trace/core";
import { parseFlags, GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR } from "../utils.js";

export async function cmdEnable(args: string[]): Promise<void> {
  await cmdSetEnabled(args, true);
}

export async function cmdSetEnabled(
  args: string[],
  enable: boolean,
): Promise<void> {
  const { positional, flags } = parseFlags(args);

  const hasGlobal = flags.global === true;
  const hasLocal = flags.local === true;
  const hasSession = flags.session === true;
  const anyScope = hasGlobal || hasLocal || hasSession;
  const dir = typeof flags.dir === "string" ? flags.dir : "global";

  if (!enable && flags.dir) {
    console.error("Error: Storage can only be set with enable.");
    process.exit(1);
  }
  if (hasSession && !positional[0]) {
    console.error("Error: session-id is required when using -s");
    process.exit(1);
  }
  if (
    positional.length !== (hasSession ? 1 : 0) ||
    (hasSession && !/^[a-zA-Z0-9_-]{1,256}$/.test(positional[0])) ||
    args.some(
      (arg) =>
        arg.startsWith("-") &&
        ![
          "-g",
          "--global",
          "-l",
          "--local",
          "-s",
          "--session",
          "-d",
          "--dir",
        ].includes(arg),
    ) ||
    args.filter((arg) => arg === "-d" || arg === "--dir").length > 1 ||
    (flags.dir && hasLocal && !hasGlobal && !hasSession)
  ) {
    console.error(
      "Error: Invalid trace options. Use -g or -s with -d global|local.",
    );
    process.exit(1);
  }
  if (flags.dir && hasSession) {
    const pinned = store.sessionStorage(
      positional[0],
      GLOBAL_TRACE_DIR,
      LOCAL_TRACE_DIR,
    );
    if (pinned && pinned !== dir) {
      console.error(
        "Error: Cannot switch storage for a recorded session (" + pinned + ").",
      );
      process.exit(1);
    }
  }

  const enabled: string[] = [];

  if (hasGlobal || !anyScope) {
    await record.initStateManager(GLOBAL_TRACE_DIR);
    if (flags.dir)
      record.setStoragePreference(dir as "global" | "local", GLOBAL_TRACE_DIR);
    record.setGlobalTraceEnabled(enable, GLOBAL_TRACE_DIR);
    enabled.push("global");
  }

  if (hasLocal) {
    await record.initStateManager(LOCAL_TRACE_DIR);
    record.setGlobalTraceEnabled(enable, LOCAL_TRACE_DIR);
    enabled.push("local");
  }

  if (hasSession) {
    const sessionId = positional[0];
    await record.initStateManager(GLOBAL_TRACE_DIR);
    if (flags.dir) {
      record.setSessionStoragePreference(
        sessionId,
        dir as "global" | "local",
        GLOBAL_TRACE_DIR,
      );
    }
    record.setSessionEnabled(sessionId, enable, GLOBAL_TRACE_DIR);
    enabled.push("session");
  }

  const action = enable ? "enabled" : "disabled";
  const storageInfo = flags.dir ? `, storage: ${dir}` : "";
  console.log(`Trace ${action} (scope: ${enabled.join(", ")}${storageInfo})`);
}
