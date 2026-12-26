import path from "node:path";
import { homedir } from "node:os";

export function getTraceDir(home = homedir()): string {
  if (process.env.OPENCODE_TRACE_DIR) return path.resolve(process.env.OPENCODE_TRACE_DIR);
  const pathApi = process.platform === "win32" ? path.win32 : path.posix;
  return pathApi.join(home, ".opencode-trace");
}

export function sanitizePath(fpath: string, userHome: string): string {
  const escapedHome = userHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return fpath.replace(new RegExp(escapedHome, "g"), "[HOME]");
}
