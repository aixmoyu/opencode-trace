import { record, store, state } from "@opencode-trace/core";
import { parseFlags, GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR } from "../utils.js";

export async function cmdStatus(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);

  const hasGlobal = flags.global === true;
  const hasLocal = flags.local === true;
  const hasSession = flags.session === true;
  const anyScope = hasGlobal || hasLocal || hasSession;

  const status: Record<string, unknown> = {};
  function configError(dir: string) {
    if (!state.hasConfigManager(dir)) return;
    const manager = state.getConfigManager(dir);
    manager.reloadConfig();
    return manager.configError;
  }

  if (hasGlobal || !anyScope) {
    await record.initStateManager(GLOBAL_TRACE_DIR);
    status.global = {
      configError: configError(GLOBAL_TRACE_DIR),
      enabled: record.getGlobalTraceEnabled(GLOBAL_TRACE_DIR),
      storage: record.getStoragePreference(GLOBAL_TRACE_DIR),
    };
  }

  if (hasLocal) {
    await record.initStateManager(LOCAL_TRACE_DIR);
    status.local = {
      configError: configError(LOCAL_TRACE_DIR),
      enabled: record.getGlobalTraceEnabled(LOCAL_TRACE_DIR),
    };
  }

  if (hasSession) {
    const sessionId = positional[0];
    if (!sessionId) {
      console.error("Error: session-id is required when using -s");
      process.exit(1);
    }
    await record.initStateManager(GLOBAL_TRACE_DIR);
    status.session = {
      id: sessionId,
      enabled: record.getSessionEnabled(sessionId, GLOBAL_TRACE_DIR),
      storage: record.getSessionStoragePreference(sessionId, GLOBAL_TRACE_DIR),
    };
  }

  if (hasGlobal && hasLocal && hasSession) {
    const sessionId = positional[0];
    const source = store.sessionStorage(
      sessionId,
      GLOBAL_TRACE_DIR,
      LOCAL_TRACE_DIR,
    );
    const enabled =
      record.getGlobalTraceEnabled(GLOBAL_TRACE_DIR) ||
      record.getGlobalTraceEnabled(LOCAL_TRACE_DIR) ||
      record.getSessionEnabled(sessionId, GLOBAL_TRACE_DIR);
    status.effective = {
      state: enabled && source !== "split" ? "RECORDING" : "PAUSED",
      storage:
        source ??
        record.getSessionStoragePreference(sessionId, GLOBAL_TRACE_DIR) ??
        record.getStoragePreference(GLOBAL_TRACE_DIR),
    };
  }
  console.log(JSON.stringify(status, null, 2));
}
