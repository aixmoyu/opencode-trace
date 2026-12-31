import { deletionRevision } from "./revision.js";
import { withStorageLocks } from "./lock.js";
import { randomUUID } from "node:crypto";
import { safeRenameSync } from "../platform.js";
import {
  onlyRelationships,
  treeRoots,
  resolveSessionTree,
  sessionMembers,
  type TreeOptions,
} from "./members.js";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { removeEmptyDirectory, readSessionMetadata } from "./location.js";
import { join } from "node:path";
import type { TraceRecord } from "../types.js";
import { ConfigManager, initConfigManager } from "../state/index.js";
import type { StoreOptions } from "./read.js";
import {
  resolveDir,
  invalidateParsedCache,
  invalidateReadCacheForSession,
} from "./read.js";
import { PARSED_CACHE_VERSION } from "../parse/index.js";

async function getManager(traceDir: string): Promise<ConfigManager> {
  return initConfigManager(traceDir);
}

export async function writeRecord(
  sessionId: string,
  seq: number,
  record: TraceRecord,
  options?: StoreOptions,
): Promise<void> {
  const traceDir = resolveDir(options);
  const manager = await getManager(traceDir);
  await manager.writeRecord(sessionId, seq, record);
}

export async function initStore(options?: StoreOptions): Promise<void> {
  const traceDir = resolveDir(options);
  await getManager(traceDir);
}

export function writeSessionMetadata(
  sessionId: string,
  metadata: import("./read.js").SessionMetadataFile,
  traceDir: string,
): void {
  const sessionDir = join(traceDir, sessionId);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  const metadataPath = join(sessionDir, "metadata.json");
  const data = { ...metadata, sessionId };
  writeFileSync(metadataPath, JSON.stringify(data, null, 2), "utf-8");
}

export function planSessionDeletion(
  sessionId: string,
  options?: TreeOptions,
): string[] {
  return sessionMembers(sessionId, options).map((member) => member.id);
}

export interface DeletionOptions extends TreeOptions {
  expectedIds?: string[];
  expectedDirs?: string[];
  expectedBackups?: string[];
  expectedRevisions?: string[];
}

export async function deleteSession(
  sessionId: string,
  options?: DeletionOptions,
): Promise<void> {
  await withStorageLocks(treeRoots(options), () =>
    deleteConfirmed(sessionId, options),
  );
}

// Old plugins sometimes wrote a parent's subSessions into the child's root.
// Prune only verified edges, retaining all unrelated links and settings.
function pruneLinks(
  root: string,
  id: string,
  removed: Set<string>,
  shadow: boolean,
) {
  const dir = join(root, id);
  const path = join(dir, "metadata.json");
  if (
    !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(path, { throwIfNoEntry: false })?.isFile()
  )
    return;
  const current = readSessionMetadata(id, root);
  if (
    current?.sessionId !== id ||
    !current.subSessions?.some((child) => removed.has(child))
  )
    return;
  const meta = JSON.parse(readFileSync(path, "utf8"));
  meta.subSessions = current.subSessions.filter((child) => !removed.has(child));
  if (shadow && !meta.subSessions.length && onlyRelationships(meta)) {
    rmSync(path);
    removeEmptyDirectory(dir);
    return;
  }
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(meta, null, 2), { flag: "wx" });
    safeRenameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function deleteConfirmed(sessionId: string, options?: DeletionOptions) {
  const { members, parent, children } = resolveSessionTree(
    sessionId,
    options,
    "delete",
  );
  const expected = options?.expectedIds;
  const dirs = options?.expectedDirs;
  const revisions = options?.expectedRevisions;
  const roots = treeRoots(options);
  const confirmedRoot = options?.traceDir ?? roots[0];
  // A legacy single-directory confirmation cannot authorize a cross-directory delete.
  if (
    (revisions &&
      (revisions.length !== members.length ||
        members.some(
          (member, i) => deletionRevision(member, false) !== revisions[i],
        ))) ||
    JSON.stringify(members.flatMap((m) => m.backups)) !==
      JSON.stringify(options?.expectedBackups ?? []) ||
    (expected &&
      (expected.length !== members.length ||
        members.some(({ id }, i) => expected[i] !== id))) ||
    members.some(
      ({ traceDir }, i) => traceDir !== (dirs?.[i] ?? confirmedRoot),
    )
  ) {
    throw new Error("Session tree changed. Review the deletion again.");
  }
  if (parent) {
    if (parent.split || (parent.meta && parent.meta.sessionId !== parent.id)) {
      throw new Error("Conflicting session metadata for " + parent.id);
    }
    for (const root of roots) {
      pruneLinks(
        root,
        parent.id,
        new Set([sessionId]),
        root !== parent.traceDir,
      );
    }
  }
  for (const { id, traceDir, missingChildren } of members) {
    const removed = new Set([...(children.get(id) ?? []), ...(missingChildren ?? [])]);
    if (!removed.size) continue;
    for (const root of roots) {
      if (root !== traceDir) pruneLinks(root, id, removed, true);
    }
  }
  for (const { id, traceDir, backups } of members.reverse()) {
    // Only remove names rediscovered on disk, never paths from the client.
    for (const file of backups) rmSync(join(traceDir, "fallback", file));
    const globalSession = join(roots[0], id);
    if (
      roots[0] !== traceDir &&
      lstatSync(globalSession, { throwIfNoEntry: false })?.isDirectory()
    ) {
      rmSync(join(globalSession, ".storage"), { force: true });
      removeEmptyDirectory(globalSession);
    }
    rmSync(join(traceDir, id), { recursive: true });
    invalidateReadCacheForSession(traceDir, id);
  }
}

export async function deleteSessions(
  sessionIds: string[],
  options?: StoreOptions,
): Promise<{
  deleted: string[];
  errors: { sessionId: string; error: string }[];
}> {
  const deleted: string[] = [];
  const errors: { sessionId: string; error: string }[] = [];

  for (const sessionId of sessionIds) {
    try {
      await deleteSession(sessionId, options);
      deleted.push(sessionId);
    } catch (e) {
      errors.push({ sessionId, error: (e as Error).message });
    }
  }

  return { deleted, errors };
}

export function writeParsedCache(
  sessionId: string,
  seq: number,
  parsed: Record<string, unknown>,
  options?: StoreOptions,
): void {
  const sessionDir = join(resolveDir(options), sessionId);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  const cachePath = join(sessionDir, `${seq}.parsed`);
  const data = { ...parsed, _pcv: PARSED_CACHE_VERSION };
  writeFileSync(cachePath, JSON.stringify(data), "utf-8");
  invalidateParsedCache(resolveDir(options), sessionId, seq);
}
