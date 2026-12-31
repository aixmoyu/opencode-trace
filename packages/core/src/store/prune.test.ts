import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPruneKeepsSomething,
  lastActivity,
  planPrune,
  pruneSessions,
  selectPruneCandidates,
  validatePruneCriteria,
  estimateSessionBytes,
  type PruneCriteria,
} from "./prune.js";
import {
  listSessionsFromBothDirs,
  listSessionsFromBothDirsAsync,
  recordActivity,
  type SessionMetaWithScope,
} from "./read.js";

let globalDir: string;
let localDir: string;

beforeEach(() => {
  globalDir = mkdtempSync(join(tmpdir(), "prune-global-"));
  localDir = mkdtempSync(join(tmpdir(), "prune-local-"));
});

afterEach(() => {
  rmSync(globalDir, { recursive: true, force: true });
  rmSync(localDir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-29T00:00:00.000Z");

function meta(
  id: string,
  updatedAt: string,
  scope: "global" | "local" = "global",
): SessionMetaWithScope {
  return { id, scope, requestCount: 1, createdAt: updatedAt, updatedAt };
}

// A record file is all the listing needs: requestAt/responseAt drive the age.
function session(
  root: string,
  id: string,
  requestAt: string,
  responseAt: string,
  extra: Record<string, string> = {},
) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "1.json"),
    JSON.stringify({
      id: 1,
      requestAt,
      responseAt,
      request: { url: "https://api.anthropic.com/v1/messages", method: "POST" },
      response: null,
      purpose: "primary",
      error: null,
    }),
  );
  writeFileSync(join(dir, "metadata.json"), JSON.stringify({ sessionId: id, ...extra }));
  return dir;
}

function iso(daysAgo: number) {
  return new Date(NOW - daysAgo * DAY).toISOString();
}

describe("validatePruneCriteria", () => {
  it("requires at least one criterion", () => {
    expect(() => validatePruneCriteria({})).toThrow("--older-than or --keep-last");
  });

  it("rejects non-positive timestamps and negative counts", () => {
    expect(() => validatePruneCriteria({ olderThan: 0 })).toThrow("positive timestamp");
    expect(() => validatePruneCriteria({ olderThan: Number.NaN })).toThrow("positive timestamp");
    expect(() => validatePruneCriteria({ keepLast: -1 })).toThrow("non-negative integer");
    expect(() => validatePruneCriteria({ keepLast: 1.5 })).toThrow("non-negative integer");
  });

  it("accepts keep-last of zero and a valid timestamp", () => {
    expect(() => validatePruneCriteria({ keepLast: 0 })).not.toThrow();
    expect(() => validatePruneCriteria({ olderThan: NOW })).not.toThrow();
  });
});

describe("lastActivity", () => {
  it("prefers updatedAt and reports unreadable stamps as unknown", () => {
    expect(lastActivity({ updatedAt: iso(1), createdAt: iso(5) })).toBe(NOW - DAY);
    expect(lastActivity({ updatedAt: null, createdAt: iso(5) })).toBe(NOW - 5 * DAY);
    expect(lastActivity({ updatedAt: "garbage", createdAt: null })).toBeNull();
    expect(lastActivity({ updatedAt: null, createdAt: null })).toBeNull();
  });
});

describe("selectPruneCandidates", () => {
  const rows = [meta("old", iso(40)), meta("recent", iso(1)), meta("middle", iso(10))];

  it("selects only sessions older than the cutoff", () => {
    const { candidates, kept } = selectPruneCandidates(rows, { olderThan: NOW - 30 * DAY });
    expect(candidates.map((s) => s.id)).toEqual(["old"]);
    expect(kept).toBe(2);
  });

  it("keeps the N most recent sessions regardless of age", () => {
    const { candidates, kept } = selectPruneCandidates(rows, { keepLast: 1 });
    expect(candidates.map((s) => s.id).sort()).toEqual(["middle", "old"]);
    expect(kept).toBe(1);
  });

  it("combines both criteria", () => {
    const { candidates } = selectPruneCandidates(rows, {
      olderThan: NOW - 5 * DAY,
      keepLast: 1,
    });
    expect(candidates.map((s) => s.id).sort()).toEqual(["middle", "old"]);
  });

  it("counts a split session once for keep-last", () => {
    const split = [meta("a", iso(1)), meta("a", iso(1), "local"), meta("b", iso(2))];
    const { candidates, kept } = selectPruneCandidates(split, { keepLast: 1 });
    expect(kept).toBe(1);
    expect(candidates.map((s) => s.id)).toEqual(["b"]);
  });

  it("never selects a session with no readable timestamps by age", () => {
    const { candidates } = selectPruneCandidates(
      [meta("undated", null as unknown as string), meta("recent", iso(1))],
      { olderThan: NOW + DAY },
    );
    // The dated session qualifies; the undated one is never proven old.
    expect(candidates.map((s) => s.id)).toEqual(["recent"]);
  });

  it("never selects a tree whose time is unverifiable, even with --keep-last", () => {
    // Review round 3: an unverifiable tree used to sort last, so --keep-last
    // never protected it and the count rule then selected it. It may be the
    // newest session, so it is kept and reported instead of ranked.
    const rows = [
      meta("undated", null as unknown as string),
      meta("older", iso(9)),
      meta("newer", iso(1)),
    ];
    const { candidates, undated } = selectPruneCandidates(rows, { keepLast: 1 });
    expect(candidates.map((s) => s.id)).toEqual(["older"]);
    expect(undated).toEqual(["undated"]);
    // It does not use up a keep-last slot: the newest dated tree is protected too.
    expect(selectPruneCandidates(rows, { keepLast: 1 }).candidates).not.toContainEqual(
      expect.objectContaining({ id: "newer" }),
    );
  });

  it("--keep-last never removes a tree whose sub-session has no record time", () => {
    // The reviewer's case: `young` recorded yesterday, its sub-session `kid`
    // has only metadata, and `old` recorded 60 days ago. `--keep-last 1` used
    // to delete `young` with `kid` and keep `old`.
    const rows = [
      meta("young", iso(1)),
      { ...meta("kid", null as unknown as string), parentID: "young" },
      meta("old", iso(60)),
    ];
    const { candidates } = selectPruneCandidates(rows, { keepLast: 1 });
    expect(candidates.map((s) => s.id)).not.toContain("young");
    // `young` cannot be placed in the order, so nothing can be shown to be
    // beyond "the newest one": nothing is selected, and `old` is reported as
    // the tree to look at. An age filter alone does not help either, because
    // `--keep-last 1` then protects `old` as the newest dated tree.
    expect(candidates.map((s) => s.id)).toEqual([]);
    expect(
      selectPruneCandidates(rows, { keepLast: 1, olderThan: NOW - 30 * DAY }).candidates.map(
        (s) => s.id,
      ),
    ).toEqual([]);
    // Removing `old` needs a rule it provably satisfies: age alone.
    expect(
      selectPruneCandidates(rows, { olderThan: NOW - 30 * DAY }).candidates.map((s) => s.id),
    ).toEqual(["old"]);
  });

  it("gives a tree one keep-last slot however many members it has", () => {
    // Review round 4: a parent and its sub-session were each counted, so
    // `--keep-last 2` protected only their tree and selected a session that
    // should have been the second one kept.
    const rows = [
      meta("parent", iso(2)),
      { ...meta("child", iso(1)), parentID: "parent" },
      meta("solo3", iso(3)),
      meta("solo60", iso(60)),
    ];
    const { candidates, kept } = selectPruneCandidates(rows, { keepLast: 2 });
    expect(candidates.map((s) => s.id)).toEqual(["solo60"]);
    // `kept` counts sessions, so the protected tree counts for two.
    expect(kept).toBe(3);
    // Three trees, so the third one is kept as well.
    expect(selectPruneCandidates(rows, { keepLast: 3 }).candidates).toEqual([]);
  });

  it("returns nothing when keep-last covers every session", () => {
    const { candidates, kept } = selectPruneCandidates(rows, { keepLast: 10 });
    expect(candidates).toEqual([]);
    expect(kept).toBe(3);
  });

  it("rejects empty criteria", () => {
    expect(() => selectPruneCandidates(rows, {} as PruneCriteria)).toThrow();
  });
});

describe("planPrune / pruneSessions", () => {
  const opts = () => ({ globalDir, localDir });

  it("protects a whole tree when any member is protected by keep-last", async () => {
    const parent = session(globalDir, "parent", iso(60), iso(60));
    const child = session(localDir, "child", iso(1), iso(1), { parentID: "parent" });
    const other = session(globalDir, "other", iso(40), iso(40));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY, keepLast: 1 }, opts());

    // The child is the most recent tree, so the parent is protected with it;
    // the unrelated old tree is still removed.
    expect(plan.entries.map((e) => e.id)).toEqual(["other"]);
    expect(plan.removedIds).toEqual(["other"]);
    const result = await pruneSessions(plan, opts());
    expect(result).toEqual({ deleted: ["other"], errors: [] });
    expect(existsSync(parent)).toBe(true);
    expect(existsSync(child)).toBe(true);
    expect(existsSync(other)).toBe(false);
  });

  it("lists and sizes a tree by every member it removes", async () => {
    session(globalDir, "parent", iso(60), iso(60));
    session(globalDir, "child", iso(40), iso(40), { parentID: "parent" });
    session(globalDir, "newer", iso(1), iso(1));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());

    expect(plan.entries.map((e) => e.id)).toEqual(["parent"]);
    expect(plan.entries[0].members.map((m) => m.id).sort()).toEqual(["child", "parent"]);
    // The tree's activity is that of its most recently active member.
    expect(plan.entries[0].updatedAt).toBe(iso(40));
    expect(plan.entries[0].members.map((m) => m.traceDir)).toEqual([globalDir, globalDir]);
    expect(plan.removedIds.sort()).toEqual(["child", "parent"]);
  });

  it("refuses to remove every session unless --keep-last was given explicitly", async () => {
    session(globalDir, "g", iso(40), iso(40));
    session(localDir, "l", iso(40), iso(40));

    const byAge = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(byAge.entries).toHaveLength(2);
    expect(() => assertPruneKeepsSomething(byAge, { olderThan: NOW - 30 * DAY })).toThrow(
      /--keep-last/,
    );

    const byCount = await planPrune({ keepLast: 0 }, opts());
    expect(byCount.entries).toHaveLength(2);
    expect(() => assertPruneKeepsSomething(byCount, { keepLast: 0 })).not.toThrow();
  });

  it("never selects a tree in which a member has no readable time", () => {
    // The parent is old on its own, but a sub-session without record times may
    // be newer than the cutoff, so the tree's age cannot be proven.
    const rows = [
      meta("parent", iso(60)),
      { ...meta("child", null as unknown as string, "local"), parentID: "parent" },
    ];
    expect(selectPruneCandidates(rows, { olderThan: NOW - 30 * DAY }).candidates).toEqual([]);
    expect(selectPruneCandidates(rows, { olderThan: NOW - 30 * DAY }).undated).toEqual(["parent"]);
  });

  it("never selects a session with a record that could not be read", () => {
    // A truncated newest record is invisible to the listing; the readable
    // older record must not make the session look old.
    const rows = [{ ...meta("ses_s", iso(60)), unreadableRecords: true }];
    expect(selectPruneCandidates(rows, { olderThan: NOW - 30 * DAY }).candidates).toEqual([]);
    expect(selectPruneCandidates(rows, { olderThan: NOW - 30 * DAY }).unreadable).toEqual([
      "ses_s",
    ]);
  });

  it("skips a directory that holds only control metadata", async () => {
    const dir = join(globalDir, "ctl");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "metadata.json"),
      JSON.stringify({ trace_enabled: false, storage_preference: "local" }),
    );
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toEqual([]);
    expect(plan.skipped).toEqual([
      { id: "ctl", reason: "No record timestamps; cannot prove the session is old." },
    ]);
    await pruneSessions(plan, opts());
    expect(existsSync(dir)).toBe(true);
  });

  it("removes only sessions older than the cutoff and keeps the rest", async () => {
    const oldDir = session(globalDir, "old", iso(40), iso(40));
    const newDir = session(globalDir, "new", iso(2), iso(2));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());

    expect(plan.total).toBe(2);
    expect(plan.entries.map((e) => e.id)).toEqual(["old"]);
    expect(plan.entries[0].reason).toBe("older-than");
    expect(plan.skipped).toEqual([]);
    expect(plan.entries[0].members[0].revision).toMatch(/^[a-f0-9]{64}$/);

    const result = await pruneSessions(plan, opts());
    expect(result).toEqual({ deleted: ["old"], errors: [] });
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(newDir)).toBe(true);
  });

  it("removes local sessions from the project storage", async () => {
    const dir = session(localDir, "local-old", iso(40), iso(40));
    session(globalDir, "global-new", iso(1), iso(1));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries.map((e) => [e.id, e.traceDir])).toEqual([["local-old", localDir]]);
    await pruneSessions(plan, opts());
    expect(existsSync(dir)).toBe(false);
  });

  it("skips a session split across both storages", async () => {
    const g = session(globalDir, "split", iso(40), iso(40));
    const l = session(localDir, "split", iso(40), iso(40));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toEqual([]);
    expect(plan.skipped.map((s) => s.id)).toEqual(["split"]);
    expect(plan.skipped[0].reason).toMatch(/migrate/i);
    await pruneSessions(plan, opts());
    expect(existsSync(g)).toBe(true);
    expect(existsSync(l)).toBe(true);
  });

  it("skips a session with a truncated newest record and says why", async () => {
    const dir = session(globalDir, "ses_s", iso(60), iso(60));
    // The newest record is cut off, as after a crash during a write.
    writeFileSync(join(dir, "2.json"), '{"id":2,"requestAt":"2026-12-28T');
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toEqual([]);
    expect(plan.skipped).toEqual([
      {
        id: "ses_s",
        reason: "A record file could not be read; cannot prove the session is old.",
      },
    ]);
    expect(existsSync(dir)).toBe(true);
  });

  it("skips an old parent whose sub-session has no record times", async () => {
    const parent = session(globalDir, "parent", iso(60), iso(60));
    mkdirSync(join(globalDir, "child"), { recursive: true });
    writeFileSync(
      join(globalDir, "child", "metadata.json"),
      JSON.stringify({ sessionId: "child", parentID: "parent" }),
    );
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toEqual([]);
    expect(plan.skipped).toEqual([
      { id: "parent", reason: "No record timestamps; cannot prove the session is old." },
    ]);
    expect(existsSync(parent)).toBe(true);
    expect(existsSync(join(globalDir, "child"))).toBe(true);
  });

  it("--keep-last keeps the newest tree whose sub-session has no record time and says so", async () => {
    // The reviewer's case, through the real planner: `young` recorded
    // yesterday and its sub-session `kid` has only metadata, `old` recorded
    // 60 days ago. `--keep-last 1` used to delete `young` with `kid`.
    const young = session(globalDir, "young", iso(1), iso(1));
    mkdirSync(join(globalDir, "kid"), { recursive: true });
    writeFileSync(
      join(globalDir, "kid", "metadata.json"),
      JSON.stringify({ sessionId: "kid", parentID: "young" }),
    );
    const old = session(globalDir, "old", iso(60), iso(60));
    const plan = await planPrune({ keepLast: 1 }, opts());

    expect(plan.entries).toEqual([]);
    expect(plan.skipped).toEqual([
      {
        id: "young",
        reason: "No record timestamps; cannot place the session among the newest ones.",
      },
    ]);
    const result = await pruneSessions(plan, opts());
    expect(result).toEqual({ deleted: [], errors: [] });
    expect(existsSync(young)).toBe(true);
    expect(existsSync(join(globalDir, "kid"))).toBe(true);
    expect(existsSync(old)).toBe(true);
  });

  it("skips a session with an active recording reservation", async () => {
    const dir = session(globalDir, "busy", iso(40), iso(40));
    writeFileSync(join(dir, "2.pending"), String(process.pid));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toEqual([]);
    expect(plan.skipped[0]).toMatchObject({ id: "busy" });
    expect(plan.skipped[0].reason).toMatch(/reservation/i);
    await pruneSessions(plan, opts());
    expect(existsSync(dir)).toBe(true);
  });

  it("refuses to delete a session whose tree changed after planning", async () => {
    const dir = session(globalDir, "parent", iso(40), iso(40));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toHaveLength(1);
    // A sub-session appears between plan and execute: the revision no longer matches.
    session(globalDir, "child", iso(40), iso(40), { parentID: "parent" });
    const result = await pruneSessions(plan, opts());
    expect(result.deleted).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].error).toMatch(/tree changed/i);
    expect(existsSync(dir)).toBe(true);
  });

  it("keeps everything when nothing matches", async () => {
    session(globalDir, "new", iso(1), iso(1));
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toEqual([]);
    expect(await pruneSessions(plan, opts())).toEqual({ deleted: [], errors: [] });
  });

  it("prunes by count when no age is given", async () => {
    session(globalDir, "a", iso(3), iso(3));
    session(globalDir, "b", iso(2), iso(2));
    session(globalDir, "c", iso(1), iso(1));
    const plan = await planPrune({ keepLast: 2 }, opts());
    expect(plan.entries.map((e) => e.id)).toEqual(["a"]);
    expect(plan.entries[0].reason).toBe("keep-last");
    await pruneSessions(plan, opts());
    expect(existsSync(join(globalDir, "a"))).toBe(false);
    expect(existsSync(join(globalDir, "b"))).toBe(true);
  });
});

describe("record activity", () => {
  const opts = () => ({ globalDir, localDir });

  // A record without a response time is the reviewer's case: `1.json` is 60
  // days old and `2.json` was requested today but never answered. Its request
  // is known activity, so the session is recent and cannot be proven idle.
  function recentUnanswered(root: string, id: string, withIndex: boolean) {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "1.json"),
      JSON.stringify({ id: 1, requestAt: iso(60), responseAt: iso(60) }),
    );
    writeFileSync(
      join(dir, "2.json"),
      JSON.stringify({ id: 2, requestAt: iso(0), responseAt: undefined }),
    );
    writeFileSync(join(dir, "metadata.json"), JSON.stringify({ sessionId: id }));
    if (withIndex) {
      writeFileSync(
        join(dir, "timeline.ndjson"),
        [
          { seq: 1, requestAt: iso(60), responseAt: iso(60) },
          { seq: 2, requestAt: iso(0), responseAt: null },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
    }
    return dir;
  }

  it.each([
    ["a record file scan", false],
    ["the timeline index", true],
  ])("counts an unanswered request as activity through %s", async (_name, withIndex) => {
    const dir = recentUnanswered(globalDir, "recent", withIndex);
    for (const rows of [
      listSessionsFromBothDirs(opts()),
      await listSessionsFromBothDirsAsync(opts()),
    ]) {
      expect(rows).toHaveLength(1);
      expect(rows[0].updatedAt).toBe(iso(0));
      expect(rows[0].incompleteRecords).toBe(true);
      expect(rows[0].unreadableRecords).toBe(false);
    }
    // Neither rule may select it: not as old, and not as beyond the newest tree.
    const plan = await planPrune({ olderThan: NOW - 30 * DAY }, opts());
    expect(plan.entries).toEqual([]);
    expect(plan.skipped.map((s) => s.id)).toEqual(["recent"]);
    expect(plan.skipped[0].reason).toContain("no response time");
    const byCount = await planPrune({ keepLast: 0 }, opts());
    expect(byCount.entries).toEqual([]);
    expect(byCount.skipped.map((s) => s.id)).toEqual(["recent"]);
    expect(existsSync(dir)).toBe(true);
  });

  it("does not treat an indexed error record as incomplete", () => {
    // An error record legitimately has no response: the index stores `null`,
    // and its request time is the session's last known activity.
    expect(recordActivity({ requestAt: iso(1), responseAt: null })).toEqual({
      at: iso(1),
      complete: true,
    });
    expect(recordActivity({ requestAt: iso(1), responseAt: iso(0) })).toEqual({
      at: iso(0),
      complete: true,
    });
    // A raw record that was cut off carries no response field at all.
    expect(recordActivity({ requestAt: iso(1) })).toEqual({ at: iso(1), complete: false });
  });
});

describe("estimateSessionBytes", () => {
  it("counts record, stream and cache files but not metadata", () => {
    const dir = session(globalDir, "size", iso(1), iso(1));
    const recordBytes = Buffer.byteLength(readFileSync(join(dir, "1.json"), "utf8"));
    writeFileSync(join(dir, "1.sse"), "x".repeat(10));
    writeFileSync(join(dir, "1.parsed"), "y".repeat(7));
    writeFileSync(join(dir, "timeline.ndjson"), "{}");
    expect(estimateSessionBytes(globalDir, "size")).toBe(recordBytes + 17);
  });

  it("returns zero for a missing session", () => {
    expect(estimateSessionBytes(globalDir, "missing")).toBe(0);
  });
});
