import { recoveryPlan } from "./recovery.js";
import { GENERATION, deletionRevision } from "./revision.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { withStorageLocks } from "./lock.js";
import { join, resolve } from "node:path";
import {
  inspectPending,
  fallbackFiles,
  isSessionId,
  sessionStorage,
} from "./location.js";
import {
  readSessionMetadata,
  resolveDir,
  type SessionMetadataFile,
  type StoreOptions,
} from "./read.js";

export interface TreeOptions extends StoreOptions {
  globalDir?: string;
  localDir?: string;
}

export interface SessionMember {
  id: string;
  traceDir: string;
  backups: string[];
}

function conflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

export function treeRoots(options?: TreeOptions) {
  const globalDir = options?.globalDir ?? resolveDir(options);
  const localDir = options?.localDir;
  return localDir && resolve(localDir) !== resolve(globalDir)
    ? [globalDir, localDir]
    : [globalDir];
}

// Check the raw keys. The metadata schema omits independent controls and
// unknown fields that must survive cleanup of a legacy relationship copy.
export function onlyRelationships(meta: Record<string, unknown>) {
  return Object.keys(meta).every(
    (key) => key === "subSessions" || key === "sessionId",
  );
}

// Resolve all edges from both parentID and subSessions before starting an
// archive or removing any files. Control-only metadata cannot claim records.
export function resolveSessionTree(
  sessionId: string,
  options?: TreeOptions,
  mode: "inspect" | "export" | "delete" = "inspect",
) {
  if (!isSessionId(sessionId)) throw new Error("Invalid session ID");
  const dirs = treeRoots(options);
  const globalDir = dirs[0];
  const sessions = new Map<
    string,
    Omit<SessionMember, "backups"> & {
      meta: SessionMetadataFile | null;
      split: boolean;
    }
  >();

  for (const traceDir of dirs) {
    if (!existsSync(traceDir)) continue;
    for (const entry of readdirSync(traceDir, { withFileTypes: true })) {
      const id = entry.name;
      if (!entry.isDirectory() || !isSessionId(id)) continue;
      const files = readdirSync(join(traceDir, id));
      if (
        !files.some(
          (f) => /^\d+\.(json|pending)$/.test(f) || f === "metadata.json",
        ) &&
        !fallbackFiles(traceDir, id).length
      )
        continue;
      const owner = sessions.has(id)
        ? sessionStorage(id, globalDir, traceDir)
        : null;
      if (owner === "global") continue;
      const meta = readSessionMetadata(id, traceDir);
      if (sessions.has(id) && !owner && !meta) continue;
      sessions.set(id, { id, traceDir, meta, split: owner === "split" });
    }
  }

  const children = new Map<string, string[]>();
  for (const { id, meta } of sessions.values()) {
    if (!meta?.parentID) continue;
    const siblings = children.get(meta.parentID) ?? [];
    siblings.push(id);
    children.set(meta.parentID, siblings);
  }
  if (!sessions.has(sessionId)) throw new Error("Session not found");
  const members: SessionMember[] = [];
  const seen = new Set<string>();
  // Older deletions could leave just a metadata file pointing to vanished
  // children. Never relax validation for a recording or a configured session.
  function strandedLinks(id: string, root: string, listed: string[]) {
    const dir = join(root, id);
    if (
      !listed.length ||
      children.has(id) ||
      readdirSync(dir).some(
        (name) => name !== "metadata.json" && name !== GENERATION,
      )
    )
      return false;
    if (
      !onlyRelationships(
        JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8")),
      )
    )
      return false;
    return listed.every(
      (child) =>
        isSessionId(child) &&
        !sessions.has(child) &&
        dirs.every(
          (base) =>
            !existsSync(join(base, child)) &&
            !fallbackFiles(base, child).length,
        ),
    );
  }

  function visit(id: string) {
    const { traceDir, meta, split } = sessions.get(id)!;
    if (split)
      conflict(
        "Records for " +
          id +
          " exist in both global and project storage. Open each directory separately with --trace-dir.",
      );
    if (
      seen.has(id) ||
      (meta && meta.sessionId !== id) ||
      (!meta && existsSync(join(traceDir, id, "metadata.json")))
    ) {
      conflict("Conflicting session metadata for " + id);
    }
    seen.add(id);
    for (const root of dirs) {
      const pending = inspectPending(root, id, undefined, mode !== "inspect");
      if (!pending) continue;
      const label = id + " request #" + pending.seq;
      if (pending.state === "recoverable") {
        const reason =
          pending.reason === "exited"
            ? "Recorder exited with unfinished files"
            : "Legacy reservation has no owner PID";
        throw Object.assign(
          new Error(
            reason +
              " for " +
              label +
              ". Review and quarantine it in the Viewer before retrying.",
          ),
          {
            statusCode: 409,
            recovery: recoveryPlan(root, id, pending),
          },
        );
      }
      if (pending.state === "backup")
        conflict(
          "Unrecovered fallback for " +
            label +
            ". Restart the plugin to recover it.",
        );
      if (pending.state === "unknown")
        conflict(
          "Cannot verify the reservation for " +
            label +
            ". Check file permissions and the recording process.",
        );
      conflict(
        "Recording or recovery in progress for " +
          label +
          ". Retry after it finishes.",
      );
    }
    const backups = fallbackFiles(traceDir, id);
    if (dirs.some((dir) => dir !== traceDir && fallbackFiles(dir, id).length)) {
      conflict("Unrecovered fallback records in another directory for " + id);
    }
    members.push({ id, traceDir, backups });
    const listed = meta?.subSessions ?? [];
    if (
      mode === "delete" &&
      id === sessionId &&
      !backups.length &&
      strandedLinks(id, traceDir, listed)
    )
      return;
    for (const child of listed) {
      if (!sessions.has(child))
        conflict("Missing child session " + child + " of " + id);
      if (sessions.get(child)?.meta?.parentID !== id)
        conflict("Conflicting parent for " + child);
    }
    for (const child of children.get(id) ?? []) visit(child);
  }
  visit(sessionId);
  const parentID = sessions.get(sessionId)?.meta?.parentID;
  const parent = parentID ? sessions.get(parentID) : undefined;
  return { members, parent, children };
}

export function sessionMembers(
  sessionId: string,
  options?: TreeOptions,
): SessionMember[] {
  return resolveSessionTree(sessionId, options).members;
}

export function lockedSessionMembers(
  sessionId: string,
  options: TreeOptions | undefined,
  mode: "export" | "delete",
) {
  return withStorageLocks(treeRoots(options), () =>
    resolveSessionTree(sessionId, options, mode).members.map((member) => ({
      ...member,
      revision: mode === "delete" ? deletionRevision(member, true) : undefined,
    })),
  );
}
