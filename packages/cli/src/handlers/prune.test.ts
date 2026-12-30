/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@opencode-trace/core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@opencode-trace/core")>();
  return {
    ...original,
    store: {
      ...original.store,
      validatePruneCriteria: vi.fn(),
      planPrune: vi.fn(),
      pruneSessions: vi.fn(),
      estimateSessionBytes: vi.fn(),
    },
  };
});

import { store as mockedCore } from "@opencode-trace/core";
import { cmdPrune } from "./prune.js";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR } from "../utils.js";

const planPruneMock = vi.mocked(mockedCore.planPrune);
const pruneSessionsMock = vi.mocked(mockedCore.pruneSessions);
const validateMock = vi.mocked(mockedCore.validatePruneCriteria);
const bytesMock = vi.mocked(mockedCore.estimateSessionBytes);

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;
let ttyDescriptor: PropertyDescriptor | undefined;

function plan(entries: { id: string; reason: "older-than" | "keep-last" }[] = []) {
  return {
    total: entries.length,
    entries: entries.map((e) => ({
      ...e,
      traceDir: GLOBAL_TRACE_DIR,
      updatedAt: "2026-01-01T00:00:00.000Z",
      members: [{ id: e.id, traceDir: GLOBAL_TRACE_DIR, backups: [], revision: "a".repeat(64) }],
    })),
    skipped: [] as { id: string; reason: string }[],
  };
}

function setTTY(value: boolean) {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    get: () => value,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit_${code}`);
  }) as never);
  ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  setTTY(false);
  validateMock.mockImplementation(() => {});
  planPruneMock.mockResolvedValue(plan());
  pruneSessionsMock.mockResolvedValue({ deleted: [], errors: [] });
  bytesMock.mockReturnValue(0);
});

afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
});

describe("cmdPrune", () => {
  it("rejects a call without criteria", async () => {
    validateMock.mockImplementation(() => {
      throw new Error("Specify at least one of --older-than or --keep-last.");
    });
    await expect(cmdPrune([])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(
      "Error: Specify at least one of --older-than or --keep-last.",
    );
    expect(planPruneMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed duration before planning", async () => {
    await expect(cmdPrune(["--older-than", "soon"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid duration: soon"));
    expect(planPruneMock).not.toHaveBeenCalled();
  });

  it("rejects a non-integer --keep-last", async () => {
    await expect(cmdPrune(["--keep-last", "1.5"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid --keep-last value: 1.5"));
    expect(planPruneMock).not.toHaveBeenCalled();
  });

  it("converts --older-than into a cutoff relative to now", async () => {
    const before = Date.now();
    await cmdPrune(["--older-than", "10d", "--dry-run"]);
    const after = Date.now();
    const criteria = planPruneMock.mock.calls[0][0];
    expect(criteria.keepLast).toBeUndefined();
    expect(criteria.olderThan).toBeGreaterThanOrEqual(before - 10 * 86_400_000);
    expect(criteria.olderThan).toBeLessThanOrEqual(after - 10 * 86_400_000);
    expect(planPruneMock.mock.calls[0][1]).toEqual({
      globalDir: GLOBAL_TRACE_DIR,
      localDir: LOCAL_TRACE_DIR,
    });
  });

  it("passes --keep-last through untouched", async () => {
    await cmdPrune(["--keep-last", "5", "--dry-run"]);
    expect(planPruneMock.mock.calls[0][0]).toEqual({ olderThan: undefined, keepLast: 5 });
  });

  it("reports when nothing matches and never deletes", async () => {
    planPruneMock.mockResolvedValue({ ...plan(), total: 3 });
    await cmdPrune(["--older-than", "30d", "--yes"]);
    expect(logSpy).toHaveBeenCalledWith("Nothing to prune (3 sessions checked).");
    expect(pruneSessionsMock).not.toHaveBeenCalled();
  });

  it("lists skipped sessions with their reason", async () => {
    planPruneMock.mockResolvedValue({
      ...plan(),
      skipped: [
        {
          id: "split",
          reason: "Session exists in both global and local storage; migrate it first.",
        },
      ],
    });
    await cmdPrune(["--older-than", "30d", "--yes"]);
    expect(logSpy).toHaveBeenCalledWith(
      "skipped  split  (Session exists in both global and local storage; migrate it first.)",
    );
  });

  it("dry-run prints the plan and deletes nothing", async () => {
    planPruneMock.mockResolvedValue(plan([{ id: "old", reason: "older-than" }]));
    bytesMock.mockReturnValue(2048);
    await cmdPrune(["--older-than", "30d", "--dry-run"]);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(output[0]).toContain("old  last:2026-01-01T00:00:00.000Z  (2.0 KB, older-than)");
    expect(output[1]).toBe("1 session to delete, 2.0 KB total.");
    expect(output[2]).toBe("Dry run: nothing was deleted.");
    expect(pruneSessionsMock).not.toHaveBeenCalled();
  });

  it("refuses to delete without --yes when stdin is not a terminal", async () => {
    planPruneMock.mockResolvedValue(plan([{ id: "old", reason: "older-than" }]));
    await expect(cmdPrune(["--older-than", "30d"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(
      "Refusing to delete without --yes when stdin is not a terminal.",
    );
    expect(pruneSessionsMock).not.toHaveBeenCalled();
  });

  it("deletes with --yes and reports the result", async () => {
    planPruneMock.mockResolvedValue(plan([{ id: "old", reason: "older-than" }]));
    pruneSessionsMock.mockResolvedValue({
      deleted: ["old"],
      errors: [{ sessionId: "other", error: "Session tree changed. Review the deletion again." }],
    });
    await expect(cmdPrune(["--older-than", "30d", "--yes"])).rejects.toThrow("exit_1");
    await planPruneMock.mock.results[0].value;
    expect(pruneSessionsMock).toHaveBeenCalledWith(await planPruneMock.mock.results[0].value, {
      globalDir: GLOBAL_TRACE_DIR,
      localDir: LOCAL_TRACE_DIR,
    });
    expect(errSpy).toHaveBeenCalledWith(
      "failed   other  (Session tree changed. Review the deletion again.)",
    );
    expect(logSpy).toHaveBeenCalledWith("Deleted 1 session, 1 failed.");
  });

  it("exits cleanly when every deletion succeeds", async () => {
    planPruneMock.mockResolvedValue(plan([{ id: "old", reason: "older-than" }]));
    pruneSessionsMock.mockResolvedValue({ deleted: ["old"], errors: [] });
    await cmdPrune(["--keep-last", "0", "--yes"]);
    expect(logSpy).toHaveBeenCalledWith("Deleted 1 session.");
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
