/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, homedir: () => process.env._TEST_DIR_ || original.homedir() };
});

vi.hoisted(() => {
  process.env._TEST_DIR_ = "/tmp/opencode-trace-delete-test";
});

import { store } from "@opencode-trace/core";
import { cmdDelete } from "./delete.js";
import * as utils from "../utils.js";

const { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR } = utils;

let deleteSessionMock: ReturnType<typeof vi.spyOn>;
let membersMock: ReturnType<typeof vi.spyOn>;
let findDirMock: ReturnType<typeof vi.spyOn>;

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;
let ttyDescriptor: PropertyDescriptor | undefined;

function setTTY(value: boolean) {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    get: () => value,
  });
}

function member(id: string, traceDir = GLOBAL_TRACE_DIR) {
  return {
    id,
    traceDir,
    backups: [] as string[],
    revision: "a".repeat(64),
  };
}

beforeEach(() => {
  deleteSessionMock = vi.spyOn(store, "deleteSession").mockResolvedValue(undefined);
  deleteSessionMock.mockClear();
  membersMock = vi.spyOn(store, "lockedSessionMembers");
  membersMock.mockResolvedValue([member("ses_old")]);
  findDirMock = vi.spyOn(utils, "findSessionTraceDir").mockReturnValue(GLOBAL_TRACE_DIR);
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit_${code}`);
  }) as never);
  ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  setTTY(false);
  membersMock.mockResolvedValue([member("ses_old")]);
});

afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  membersMock.mockRestore();
  findDirMock.mockRestore();
  if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
});

describe("cmdDelete", () => {
  it("requires at least one session ID", async () => {
    await expect(cmdDelete([])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Specify at least one session ID"));
  });

  it("rejects malformed session IDs", async () => {
    await expect(cmdDelete(["bad id"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith("Error: Invalid session ID format: bad id");
    expect(membersMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown session before planning", async () => {
    findDirMock.mockReturnValue(null);
    await expect(cmdDelete(["ses_unknown", "--yes"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith("Error: Session not found: ses_unknown");
    expect(membersMock).not.toHaveBeenCalled();
  });

  it("refuses a split session and points at migrate", async () => {
    findDirMock.mockImplementation(() => {
      throw new Error(
        "Session has records in both global and project storage. Back up both directories before exporting.",
      );
    });
    await expect(cmdDelete(["ses_split", "--yes"])).rejects.toThrow("exit_1");
    expect(findDirMock).toHaveBeenCalledWith("ses_split");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("both global and project storage"));
    expect(membersMock).not.toHaveBeenCalled();
    expect(deleteSessionMock).not.toHaveBeenCalled();
  });

  it("refuses to delete without --yes when stdin is not a terminal", async () => {
    await expect(cmdDelete(["ses_old"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(
      "Refusing to delete without --yes when stdin is not a terminal.",
    );
    expect(deleteSessionMock).not.toHaveBeenCalled();
  });

  it("refuses a value on a bare option before touching any record", async () => {
    // Review round 3: `delete s --dry-run=true` used to delete s, because the
    // lenient parser dropped the unknown spelling and ran for real.
    for (const arg of [
      "--dry-run=true",
      "--dry-run=",
      "--yes=false",
      "--yes=true",
      "--force",
      "--force=1",
    ]) {
      vi.clearAllMocks();
      await expect(cmdDelete(["ses_old", arg, "--yes"])).rejects.toThrow("exit_1");
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^Error: (Option --|Unknown option)/),
      );
    }
    expect(deleteSessionMock).not.toHaveBeenCalled();
    expect(membersMock).not.toHaveBeenCalled();
  });

  it("plans with expected revisions and deletes with --yes", async () => {
    await cmdDelete(["ses_old", "--yes"]);
    expect(membersMock).toHaveBeenCalledWith(
      "ses_old",
      { globalDir: GLOBAL_TRACE_DIR, localDir: LOCAL_TRACE_DIR, traceDir: GLOBAL_TRACE_DIR },
      "delete",
    );
    expect(deleteSessionMock).toHaveBeenCalledWith("ses_old", {
      globalDir: GLOBAL_TRACE_DIR,
      localDir: LOCAL_TRACE_DIR,
      traceDir: GLOBAL_TRACE_DIR,
      expectedIds: ["ses_old"],
      expectedRevisions: ["a".repeat(64)],
      expectedDirs: [GLOBAL_TRACE_DIR],
      expectedBackups: [],
    });
    expect(logSpy).toHaveBeenCalledWith("deleted ses_old");
    expect(logSpy).toHaveBeenCalledWith("Deleted 1 session.");
  });

  it("deduplicates session IDs", async () => {
    await cmdDelete(["ses_old", "ses_old", "--yes"]);
    expect(membersMock).toHaveBeenCalledTimes(1);
  });

  it("dry-run only describes the plan, even together with --yes", async () => {
    await cmdDelete(["ses_old", "--dry-run", "--yes"]);
    expect(logSpy).toHaveBeenCalledWith("ses_old  (global, 1 session in tree)");
    expect(logSpy).toHaveBeenCalledWith("Dry run: nothing was deleted.");
    expect(deleteSessionMock).not.toHaveBeenCalled();
  });

  it("deletes a tree once when both a child and its parent are named, in either order", async () => {
    for (const order of [
      ["ses_child", "ses_parent"],
      ["ses_parent", "ses_child"],
    ]) {
      vi.clearAllMocks();
      // The parent's plan owns the whole tree; the child's plan only knows itself.
      membersMock.mockImplementation(async (id: string) =>
        id === "ses_parent" ? [member("ses_parent"), member("ses_child")] : [member(id)],
      );

      await cmdDelete([...order, "--yes"]);

      expect(deleteSessionMock).toHaveBeenCalledTimes(1);
      expect(deleteSessionMock).toHaveBeenCalledWith(
        "ses_parent",
        expect.objectContaining({ expectedIds: ["ses_parent", "ses_child"] }),
      );
      expect(logSpy).toHaveBeenCalledWith("note     ses_child is removed with ses_parent");
      expect(logSpy).toHaveBeenCalledWith(
        "ses_parent  [+1 sub-session]  (global, 2 sessions in tree)",
      );
      expect(logSpy).toHaveBeenCalledWith("Deleted 1 session.");
      expect(exitSpy).not.toHaveBeenCalled();
    }
  });

  it("reports failures and exits 1", async () => {
    deleteSessionMock.mockRejectedValue(
      new Error("Session tree changed. Review the deletion again."),
    );
    await expect(cmdDelete(["ses_old", "--yes"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(
      "failed  ses_old: Session tree changed. Review the deletion again.",
    );
    expect(logSpy).toHaveBeenCalledWith("Deleted 0 sessions, 1 failed.");
  });
});
