import type {
  StorageLocation,
  TracePlugin,
  TraceScope,
} from "./plugin-instance.js";

export function formatStatus(
  instance: TracePlugin,
  sessionId?: string,
): string {
  const status = instance.getScopeStatus(sessionId);
  return [
    "Trace Status:",
    ...(status.globalError ? ["Global: " + status.globalError] : []),
    ...(status.localError ? ["Local: " + status.localError] : []),
    `  Global  : ${status.globalEnabled ? "ON" : "OFF"}`,
    `  Local   : ${status.localEnabled ? "ON" : "OFF"}`,
    `  Session : ${status.sessionEnabled === null ? "not set" : status.sessionEnabled ? "ON" : "OFF"}`,
    `  Effective: ${status.effectiveEnabled ? "RECORDING" : "PAUSED"}`,
    `  Storage : ${status.storageLocation}`,
    ...(status.storageLocation === "split"
      ? ["Back up both directories. Recording paused for this split session."]
      : []),
  ].join("\n");
}

const usage = [
  "Usage: /trace <on|off|status> [-g] [-l] [-s] [-d global|local]",
  "Commands: on, off, status, help. Default scope: global.",
  "-g global, -l project, -s session. Any enabled scope records.",
  "Use -d with on and -g or -s. Existing recordings stay in their original location.",
].join("\n");

const flags = new Map<string, TraceScope>([
  ["-g", "global"],
  ["--global", "global"],
  ["-l", "local"],
  ["--local", "local"],
  ["-s", "session"],
  ["--session", "session"],
]);

export function runTraceCommand(
  instance: TracePlugin,
  sessionID: string,
  args: string,
): string {
  const [name, ...tokens] = args.trim().split(/\s+/);
  const cmd = name.toLowerCase();
  if (!cmd || cmd === "help") return usage;
  const enabled = cmd === "on" || cmd === "enable";
  if (!enabled && !["off", "disable", "status"].includes(cmd)) {
    return `Unknown command: ${cmd}. Use /trace on, /trace off, or /trace status.`;
  }
  const scopes = new Set<TraceScope>();
  let dir: StorageLocation | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const scope = flags.get(tokens[i]);
    if (scope) scopes.add(scope);
    else if (tokens[i] === "-d" || tokens[i] === "--dir") {
      const value = tokens[++i];
      if (!enabled || dir || (value !== "global" && value !== "local")) {
        return "Invalid storage option. Use /trace on -g or -s with -d global|local.";
      }
      dir = value;
    } else return "Invalid trace option. Use /trace help.";
  }
  if (!scopes.size) scopes.add("global");
  if (dir && !scopes.has("session") && !scopes.has("global")) {
    return (
      "Project scope has no storage preference. Use /trace on -l -s -d " + dir
    );
  }
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(sessionID)) return "Invalid session ID.";
  if (cmd === "status") return formatStatus(instance, sessionID);
  const pinned = dir && instance.recordedLocation(sessionID);
  if (dir && scopes.has("session") && pinned && pinned !== dir) {
    return (
      `Cannot switch storage for this session (${pinned}). Start a new session.\n` +
      formatStatus(instance, sessionID)
    );
  }
  const state = instance.getStateManager()!;
  const done: string[] = [];
  const failed: string[] = [];
  for (const scope of scopes) {
    try {
      if (scope === "session") {
        if (dir) state.setSessionStoragePreference(sessionID, dir);
        state.setSessionEnabled(sessionID, enabled ? true : null);
      } else {
        const target =
          scope === "global" ? state : instance.getLocalConfigManager()!;
        if (scope === "global" && dir) target.setStoragePreference(dir);
        target.setGlobalState("global_trace_enabled", String(enabled));
      }
      done.push(scope);
    } catch {
      failed.push(scope);
    }
  }
  const lines = [];
  if (failed.length)
    lines.push("Failed to save trace settings for: " + failed.join(", "));
  if (done.length) {
    lines.push(
      `Trace ${enabled ? "enabled" : "disabled"} (scope: ${done.join(", ")}${dir ? ", storage: " + dir : ""})`,
    );
  }
  if (pinned && pinned !== dir)
    lines.push("Existing session remains in " + pinned + " storage.");
  lines.push(formatStatus(instance, sessionID));
  return lines.join("\n");
}
