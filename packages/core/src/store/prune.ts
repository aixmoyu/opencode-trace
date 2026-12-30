// Retention: choose sessions to remove by age or count, then delete them through
// the same revision-checked path the viewer uses. Planning never touches disk;
// execution re-verifies every member so a session that changed between the two
// steps (new records, a sub-session, a split) is skipped instead of removed.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { lockedSessionMembers, type SessionMember } from "./members.js";
import { deleteSession } from "./write.js";
import { sessionStorage } from "./location.js";
import {
  listSessionsFromBothDirsAsync,
  type BothDirsOptions,
  type SessionMetaWithScope,
} from "./read.js";

export interface PruneCriteria {
  /** Remove sessions whose last activity is before this epoch (ms). */
  olderThan?: number;
  /** Keep this many most-recent sessions regardless of age. */
  keepLast?: number;
}

export interface PrunePlanEntry {
  id: string;
  traceDir: string;
  updatedAt: string | null;
  reason: "older-than" | "keep-last";
  members: (SessionMember & { revision: string })[];
}

export interface PruneSkip {
  id: string;
  reason: string;
}

export interface PrunePlan {
  entries: PrunePlanEntry[];
  /** Sessions matching the criteria that were left alone, with why. */
  skipped: PruneSkip[];
  /** Number of sessions inspected. */
  total: number;
}

export function validatePruneCriteria(criteria: PruneCriteria): void {
  const { olderThan, keepLast } = criteria;
  if (olderThan === undefined && keepLast === undefined) {
    throw new Error("Specify at least one of --older-than or --keep-last.");
  }
  if (olderThan !== undefined && (!Number.isFinite(olderThan) || olderThan <= 0)) {
    throw new Error("--older-than must resolve to a positive timestamp.");
  }
  if (keepLast !== undefined && (!Number.isInteger(keepLast) || keepLast < 0)) {
    throw new Error("--keep-last must be a non-negative integer.");
  }
}

// A session whose timestamps cannot be read counts as oldest (0) so that
// age-based pruning still reaches it.
export function lastActivity(
  session: Pick<SessionMetaWithScope, "updatedAt" | "createdAt">,
): number {
  const stamp = session.updatedAt ?? session.createdAt;
  const time = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isNaN(time) ? 0 : time;
}

// Pure selection so the rule itself is cheap to test. --keep-last counts
// distinct sessions, so a caller that passes unmerged rows (one per storage)
// still gets one slot per split session.
export function selectPruneCandidates(
  sessions: SessionMetaWithScope[],
  criteria: PruneCriteria,
): { candidates: SessionMetaWithScope[]; kept: number } {
  validatePruneCriteria(criteria);
  const ordered = [...sessions].sort(
    (a, b) => lastActivity(b) - lastActivity(a) || a.id.localeCompare(b.id),
  );
  const protectedIds = new Set<string>();
  for (const session of ordered) {
    if (criteria.keepLast === undefined || protectedIds.size >= criteria.keepLast) break;
    protectedIds.add(session.id);
  }
  const cutoff = criteria.olderThan;
  const candidates = ordered.filter((session) => {
    if (protectedIds.has(session.id)) return false;
    return cutoff === undefined || lastActivity(session) < cutoff;
  });
  return {
    candidates,
    kept: new Set(sessions.map((s) => s.id)).size - new Set(candidates.map((s) => s.id)).size,
  };
}

function hasActiveReservation(dir: string, id: string): boolean {
  try {
    return readdirSync(join(dir, id)).some((name) => /^\d+\.pending$/.test(name));
  } catch {
    return false;
  }
}

export async function planPrune(
  criteria: PruneCriteria,
  options: BothDirsOptions,
): Promise<PrunePlan> {
  validatePruneCriteria(criteria);
  const sessions = await listSessionsFromBothDirsAsync(options);
  const { candidates } = selectPruneCandidates(sessions, criteria);
  const entries: PrunePlanEntry[] = [];
  const skipped: PruneSkip[] = [];
  for (const session of candidates) {
    // A split session owns records in both storages; merging it is a separate,
    // explicit operation, so retention never touches it.
    if (
      options.localDir &&
      sessionStorage(session.id, options.globalDir, options.localDir) === "split"
    ) {
      skipped.push({
        id: session.id,
        reason: "Session exists in both global and local storage; migrate it first.",
      });
      continue;
    }
    const traceDir = session.scope === "local" ? options.localDir : options.globalDir;
    if (!traceDir) {
      skipped.push({ id: session.id, reason: "Local storage directory is not configured." });
      continue;
    }
    if (hasActiveReservation(traceDir, session.id)) {
      skipped.push({ id: session.id, reason: "Session has an active recording reservation." });
      continue;
    }
    try {
      const members = await lockedSessionMembers(session.id, { ...options, traceDir }, "delete");
      const revisions = members.flatMap((m) =>
        m.revision ? [{ ...m, revision: m.revision }] : [],
      );
      if (revisions.length !== members.length) {
        skipped.push({
          id: session.id,
          reason: "Session tree could not be verified for deletion.",
        });
        continue;
      }
      entries.push({
        id: session.id,
        traceDir,
        updatedAt: session.updatedAt ?? null,
        reason: criteria.olderThan !== undefined ? "older-than" : "keep-last",
        members: revisions,
      });
    } catch (err) {
      skipped.push({ id: session.id, reason: (err as Error).message });
    }
  }
  return { entries, skipped, total: new Set(sessions.map((s) => s.id)).size };
}

export async function pruneSessions(
  plan: PrunePlan,
  options: BothDirsOptions,
): Promise<{ deleted: string[]; errors: { sessionId: string; error: string }[] }> {
  const deleted: string[] = [];
  const errors: { sessionId: string; error: string }[] = [];
  for (const entry of plan.entries) {
    try {
      await deleteSession(entry.id, {
        ...options,
        traceDir: entry.traceDir,
        expectedIds: entry.members.map((m) => m.id),
        expectedRevisions: entry.members.map((m) => m.revision),
        expectedDirs: entry.members.map((m) => m.traceDir),
        expectedBackups: entry.members.flatMap((m) => m.backups),
      });
      deleted.push(entry.id);
    } catch (err) {
      errors.push({ sessionId: entry.id, error: (err as Error).message });
    }
  }
  return { deleted, errors };
}

// Bytes of record files, for dry-run output. Cache and index files excluded.
export function estimateSessionBytes(traceDir: string, id: string): number {
  let total = 0;
  let names: string[];
  try {
    names = readdirSync(join(traceDir, id));
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!/^\d+\.(json|sse|parsed)$/.test(name)) continue;
    try {
      total += statSync(join(traceDir, id, name)).size;
    } catch {
      // A record removed between readdir and stat contributes nothing.
    }
  }
  return total;
}
