// Retention: choose sessions to remove by age or count, then delete them through
// the same revision-checked path the viewer uses. Planning never touches disk;
// execution re-verifies every member so a session that changed between the two
// steps (new records, a sub-session, a split) is skipped instead of removed.
//
// Retention rules:
//  * A session tree (a session plus its sub-sessions) is removed as a whole. If
//    any member is protected by --keep-last, the whole tree is kept.
//  * The plan's eligibility and the deletion revisions come from the same
//    locked snapshot, so a session that receives records while pruning waits
//    for the storage lock is re-evaluated, not deleted on stale evidence.
//  * Without an explicit --keep-last, a plan that would remove every session is
//    refused: an age filter must never empty the storage on its own.
//  * A session whose activity time cannot be verified (no records, only control
//    metadata such as a trace switch) is never selected by age.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveSessionTree, treeRoots, type SessionMember } from "./members.js";
import { deleteSession } from "./write.js";
import { sessionStorage } from "./location.js";
import {
  listSessionsFromBothDirsAsync,
  type BothDirsOptions,
  type SessionMetaWithScope,
} from "./read.js";
import { withStorageLocks } from "./lock.js";
import { deletionRevision } from "./revision.js";

export interface PruneCriteria {
  /** Remove sessions whose last activity is before this epoch (ms). */
  olderThan?: number;
  /** Keep this many most-recent session trees regardless of age. */
  keepLast?: number;
}

export interface PrunePlanEntry {
  id: string;
  traceDir: string;
  updatedAt: string | null;
  reason: "older-than" | "keep-last";
  /** Every member removed for this entry: the session and its sub-sessions. */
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
  /** Number of distinct sessions inspected. */
  total: number;
  /** Distinct member IDs the plan removes (roots plus their sub-sessions). */
  removedIds: string[];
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

// `null` when the session's activity cannot be verified: it has no record whose
// timestamps could be read. Such a session is never old enough to prune.
export function lastActivity(
  session: Pick<SessionMetaWithScope, "updatedAt" | "createdAt">,
): number | null {
  const stamp = session.updatedAt ?? session.createdAt;
  const time = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isNaN(time) ? null : time;
}

// A session tree is a root plus every sub-session below it. Trees are the unit
// of retention: they protect each other and are removed together.
export function sessionTrees(
  sessions: Pick<
    SessionMetaWithScope,
    "id" | "parentID" | "createdAt" | "updatedAt" | "unreadableRecords" | "incompleteRecords"
  >[],
) {
  type Row = Pick<
    SessionMetaWithScope,
    "id" | "parentID" | "createdAt" | "updatedAt" | "unreadableRecords" | "incompleteRecords"
  >;
  const byId = new Map<string, Row>();
  for (const session of sessions) if (!byId.has(session.id)) byId.set(session.id, session);
  const parent = (id: string) => {
    const p = byId.get(id)?.parentID;
    return p && byId.has(p) ? p : null;
  };
  const rootOf = (id: string) => {
    let root = id;
    for (let depth = 0; depth < byId.size && parent(root); depth++) root = parent(root)!;
    return root;
  };
  const members = new Map<string, Set<string>>();
  for (const id of byId.keys()) {
    const root = rootOf(id);
    members.set(root, new Set([...(members.get(root) ?? []), id]));
  }
  return { rootOf, members, byId };
}

// Pure selection so the rule itself is cheap to test. --keep-last counts
// distinct session trees, so a caller that passes unmerged rows (one per
// storage) still gets one slot per split session, and a sub-session never
// takes a slot from an unrelated session.
// A tree's activity time can only be trusted when every member is fully
// listed: no record that failed to parse (its time is unknown) and no record
// without a response time (it may still be in flight or have been cut off).
const timeUnverifiable = (row: { unreadableRecords?: boolean; incompleteRecords?: boolean }) =>
  !!row.unreadableRecords || !!row.incompleteRecords;

export function selectPruneCandidates(
  sessions: SessionMetaWithScope[],
  criteria: PruneCriteria,
): {
  candidates: SessionMetaWithScope[];
  kept: number;
  undated: string[];
  unreadable: string[];
  incomplete: string[];
} {
  validatePruneCriteria(criteria);
  const { byId, rootOf, members } = sessionTrees(sessions);
  // The activity of a tree is that of its most recently active member, but
  // only when every member's time is known: a member without a readable time
  // may be the most recent one, so the tree's activity is then unverified.
  // A member with a record that could not be read has the same effect, because
  // the unreadable record may be the newest.
  const activity = new Map<string, number | null>();
  for (const [root, ids] of members) {
    const rows = [...ids].map((id) => byId.get(id)!);
    const times = rows.map((row) => lastActivity(row));
    const unreadable = rows.some(timeUnverifiable);
    const known = times.filter((t): t is number => t !== null);
    activity.set(root, known.length !== times.length || unreadable ? null : Math.max(...known));
  }
  const distinct: SessionMetaWithScope[] = sessions.filter(
    (s, i, all) => all.findIndex((o) => o.id === s.id) === i,
  );
  // Newest first. A tree whose time is unverifiable cannot be placed in that
  // order, so it is kept apart instead of being sorted last: sorted last it
  // would never be protected by --keep-last, yet --keep-last alone selects
  // everything that is not protected, which deleted the newest session
  // whenever one of its sub-sessions had no record time.
  const ordered = distinct
    .map((session) => ({ session, time: activity.get(rootOf(session.id)) ?? null }))
    .sort((a, b) => {
      if (a.time === null || b.time === null)
        return a.time === b.time
          ? a.session.id.localeCompare(b.session.id)
          : a.time === null
            ? 1
            : -1;
      return b.time - a.time || a.session.id.localeCompare(b.session.id);
    });

  const protectedTrees = new Set<string>();
  // `--keep-last N` protects the N newest trees that can be ordered by time.
  // A tree whose time is unverifiable is protected as well, without using a
  // slot: it may be newer than every dated tree, so removing it could delete
  // the newest session, while letting it take the slot would expose the
  // newest dated tree instead.
  for (const { session, time } of ordered) {
    if (time === null) protectedTrees.add(rootOf(session.id));
  }
  let dated = 0;
  const counted = new Set<string>();
  for (const { session, time } of ordered) {
    if (criteria.keepLast === undefined || dated >= criteria.keepLast) break;
    if (time === null) continue;
    // A tree has one slot however many members it has, so the rows of a tree
    // that is already protected are stepped over without being counted.
    const root = rootOf(session.id);
    if (counted.has(root)) continue;
    counted.add(root);
    protectedTrees.add(root);
    dated++;
  }
  const cutoff = criteria.olderThan;
  const selected = ordered.filter(({ session, time }) => {
    if (protectedTrees.has(rootOf(session.id))) return false;
    // --keep-last on its own removes every tree beyond the protected ones.
    // A tree with no verifiable time is never selected, by either rule.
    if (time === null) return false;
    if (cutoff === undefined) return true;
    return time < cutoff;
  });
  // A tree is removed as a whole, so it is listed once, by its root. The
  // root may sit in either storage; the entry carries the scope of the row
  // that represents it.
  const seen = new Set<string>();
  const candidates: SessionMetaWithScope[] = [];
  for (const { session } of selected) {
    const root = rootOf(session.id);
    if (seen.has(root)) continue;
    seen.add(root);
    candidates.push(byId.get(root) as SessionMetaWithScope);
  }
  return {
    candidates,
    kept: distinct.length - new Set(candidates.flatMap((c) => [...(members.get(c.id) ?? [])])).size,
    // Reported by what makes a tree's time unknowable: an unreadable record
    // wins, otherwise any member without a record time.
    undated: [...members]
      .filter(
        ([, ids]) =>
          [...ids].some((id) => lastActivity(byId.get(id)!) === null) &&
          ![...ids].some((id) => timeUnverifiable(byId.get(id)!)),
      )
      .map(([root]) => root),
    unreadable: [...members]
      .filter(([, ids]) => [...ids].some((id) => byId.get(id)!.unreadableRecords))
      .map(([root]) => root),
    incomplete: [...members]
      .filter(
        ([, ids]) =>
          ![...ids].some((id) => byId.get(id)!.unreadableRecords) &&
          [...ids].some((id) => byId.get(id)!.incompleteRecords),
      )
      .map(([root]) => root),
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
  const { candidates, undated, unreadable, incomplete } = selectPruneCandidates(sessions, criteria);
  const { byId, members } = sessionTrees(sessions);
  const entries: PrunePlanEntry[] = [];
  // A session whose age cannot be verified is reported, not silently ignored,
  // so an operator sees why an old-looking directory was left alone. A tree
  // with a partly unknown time is reported by the reason that makes it unknowable.
  // Both rules need a verifiable time: age to prove a tree is old, and
  // --keep-last to place it among the newest trees. So the trees are reported
  // whichever rule is in use, with the reason that fits the rule.
  const byAge = criteria.olderThan !== undefined;
  const skipped: PruneSkip[] = [
    ...incomplete.map((id) => ({
      id,
      reason: byAge
        ? "A record has no response time; the session may still be recording, so it cannot be proven old."
        : "A record has no response time; the session may still be recording, so it cannot be placed among the newest ones.",
    })),
    ...unreadable.map((id) => ({
      id,
      reason: byAge
        ? "A record file could not be read; cannot prove the session is old."
        : "A record file could not be read; cannot place the session among the newest ones.",
    })),
    ...undated
      .filter((id) => !unreadable.includes(id))
      .map((id) => ({
        id,
        reason: byAge
          ? "No record timestamps; cannot prove the session is old."
          : "No record timestamps; cannot place the session among the newest ones.",
      })),
  ];
  const roots = treeRoots(options);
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
      // Eligibility and deletion revisions come from one locked snapshot: a
      // session that receives records while this waits for the lock is seen
      // here with its new activity time, not with the one taken at listing.
      // The storage lock is not re-entrant, so the tree is resolved here rather
      // than through `lockedSessionMembers`, which takes the same lock again.
      const verified = await withStorageLocks(roots, async () => {
        // Preview revisions: files under an active reservation still count.
        const members = resolveSessionTree(
          session.id,
          { ...options, traceDir },
          "delete",
        ).members.map((member) => ({ ...member, revision: deletionRevision(member, true) }));
        if (members.some((m) => !m.revision)) return { members, stillEligible: false };
        // Re-derive eligibility from a fresh listing under the same lock; a
        // sub-session recorded meanwhile, or a record written to this session,
        // changes the tree's activity and may protect it.
        const refreshed = await listSessionsFromBothDirsAsync(options);
        const stillEligible = selectPruneCandidates(refreshed, criteria).candidates.some(
          (c) => c.id === session.id,
        );
        return { members, stillEligible };
      });
      if (!verified.stillEligible) {
        skipped.push({ id: session.id, reason: "Session activity changed while planning." });
        continue;
      }
      entries.push({
        id: session.id,
        traceDir,
        // The tree is as recent as its most recently active member.
        updatedAt:
          [...(members.get(session.id) ?? [])]
            .map((id) => byId.get(id)?.updatedAt ?? byId.get(id)?.createdAt)
            .filter((t): t is string => !!t)
            .sort()
            .pop() ?? null,
        reason: criteria.olderThan !== undefined ? "older-than" : "keep-last",
        members: verified.members.filter(
          (m): m is SessionMember & { revision: string } => !!m.revision,
        ),
      });
    } catch (err) {
      skipped.push({ id: session.id, reason: (err as Error).message });
    }
  }
  const removedIds = [...new Set(entries.flatMap((e) => e.members.map((m) => m.id)))];
  return {
    entries,
    skipped,
    total: new Set(sessions.map((s) => s.id)).size,
    removedIds,
  };
}

/**
 * Without an explicit --keep-last, refuse a plan that removes every session:
 * an age filter alone must never empty the storage. `--keep-last 0` is an
 * explicit request to keep nothing, so it is allowed through.
 */
export function assertPruneKeepsSomething(plan: PrunePlan, criteria: PruneCriteria): void {
  if (criteria.keepLast !== undefined) return;
  if (plan.removedIds.length && plan.removedIds.length >= plan.total) {
    throw Object.assign(
      new Error(
        "This would remove every session. Pass --keep-last <n> to confirm how many to keep.",
      ),
      { statusCode: 400 },
    );
  }
}

export async function pruneSessions(
  plan: PrunePlan,
  options: BothDirsOptions,
): Promise<{ deleted: string[]; errors: { sessionId: string; error: string }[] }> {
  const deleted: string[] = [];
  const errors: { sessionId: string; error: string }[] = [];
  // Each tree is removed once: a root whose sub-session is also a plan entry
  // would otherwise fail its own revision check after the child was removed.
  const covered = new Set<string>();
  // Roots first: deleting a tree also removes every sub-session it covers.
  const isCoveredElsewhere = (id: string) =>
    plan.entries.some((other) => other.id !== id && other.members.some((m) => m.id === id));
  const ordered = [...plan.entries].sort(
    (a, b) => Number(isCoveredElsewhere(a.id)) - Number(isCoveredElsewhere(b.id)),
  );
  for (const entry of ordered) {
    if (covered.has(entry.id)) continue;
    covered.add(entry.id);
    for (const member of entry.members) covered.add(member.id);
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
