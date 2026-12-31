/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, homedir: () => process.env._TEST_DIR_ || original.homedir() };
});

vi.hoisted(() => {
  process.env._TEST_DIR_ = "/tmp/opencode-trace-import-test";
});

import { store } from "@opencode-trace/core";
import { cmdImport } from "./import.js";
import { GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR } from "../utils.js";

let importMock: ReturnType<typeof vi.spyOn>;

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;
let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ot-import-"));
  importMock = vi.spyOn(store, "importSessionZip");
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit_${code}`);
  }) as never);
});

afterEach(() => {
  importMock.mockRestore();
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  rmSync(tempDir, { recursive: true, force: true });
});

function zip(name = "export.zip", content = name): string {
  const file = join(tempDir, name);
  writeFileSync(file, Buffer.from(content));
  return file;
}

describe("cmdImport", () => {
  it("requires a ZIP file", async () => {
    await expect(cmdImport([])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Specify at least one ZIP export file"),
    );
    expect(importMock).not.toHaveBeenCalled();
  });

  it("rejects an invalid conflict strategy", async () => {
    await expect(cmdImport([zip(), "--on-conflict", "merge"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(
      "Error: Invalid --on-conflict value: merge. Valid: prompt, rename, skip, overwrite",
    );
    expect(importMock).not.toHaveBeenCalled();
  });

  it("rejects a missing file", async () => {
    await expect(cmdImport([join(tempDir, "missing.zip")])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("File not found"));
  });

  it("--dry-run passes the flag through and reports the plan instead of a result", async () => {
    importMock.mockResolvedValue({
      status: "success",
      dryRun: true,
      importedSessions: [
        { sessionId: "ses_a", requestCount: 3, strategy: "none" },
        { sessionId: "ses_b", requestCount: 1, strategy: "rename", newId: "ses_b-imported" },
      ],
    });

    await cmdImport([zip(), "--dry-run", "--to", "local"]);

    // The plan is produced by the store, so the store must be told it is a
    // dry run and must never write.
    expect(importMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        traceDir: LOCAL_TRACE_DIR,
        otherDir: GLOBAL_TRACE_DIR,
        conflictStrategy: "prompt",
        dryRun: true,
      }),
    );
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(output).toContain("ses_b -> ses_b-imported  (1 requests, rename)");
    expect(output).toContain(
      "Would import 2 sessions to project storage. Dry run: nothing was imported.",
    );
    expect(output.join("\n")).not.toMatch(/^Imported /m);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("previews several files against the names the earlier ones would claim", async () => {
    // Two archives holding the same session. In a real batch the first has
    // claimed the name by the time the second is imported, so the second is
    // renamed; the preview of the batch must say the same thing.
    importMock.mockResolvedValue({ status: "success", dryRun: true, importedSessions: [] });
    // (The same path twice would be one file: the command imports a file once.)
    await cmdImport([zip("a.zip"), zip("b.zip"), "--dry-run", "--on-conflict", "rename"]);
    expect(importMock).toHaveBeenCalledTimes(2);
    const options = importMock.mock.calls.map(
      (call: unknown[]) => call[1] as { reservedIds?: Set<string> },
    );
    const reserved = options.map((o: { reservedIds?: Set<string> }) => o.reservedIds);
    expect(reserved[0]).toBeInstanceOf(Set);
    expect(reserved[1]).toBe(reserved[0]);
  });

  it("without --dry-run the store performs the import", async () => {
    importMock.mockResolvedValue({
      status: "success",
      importedSessions: [{ sessionId: "ses_a", requestCount: 3, strategy: "none" }],
    });

    await cmdImport([zip()]);

    expect(importMock.mock.calls[0][1]).toMatchObject({ dryRun: false });
    expect(logSpy).toHaveBeenCalledWith("Imported 1 session.");
  });

  it("reports conflicts and exits 1 without importing under the prompt strategy", async () => {
    const file = zip();
    importMock.mockResolvedValue({
      status: "conflict",
      conflicts: [
        {
          sessionId: "ses_dup",
          existing: { requestCount: 3, createdAt: "2026-01-01T00:00:00.000Z" },
          importing: { requestCount: 5, createdAt: "2025-01-01T00:00:00.000Z" },
        },
      ],
    });
    await expect(cmdImport([file])).rejects.toThrow("exit_1");
    expect(importMock).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        traceDir: GLOBAL_TRACE_DIR,
        otherDir: LOCAL_TRACE_DIR,
        conflictStrategy: "prompt",
        dryRun: false,
      }),
    );
    expect(logSpy).toHaveBeenCalledWith("Conflicting sessions (nothing was imported):");
    expect(logSpy).toHaveBeenCalledWith(
      "  ses_dup  existing: 3 requests since 2026-01-01T00:00:00.000Z; archive: 5 requests from 2025-01-01T00:00:00.000Z",
    );
    expect(logSpy).toHaveBeenCalledWith(
      "Re-run with --on-conflict rename|skip|overwrite to resolve.",
    );
  });

  it("lists imported sessions with their strategy and new ID", async () => {
    const file = zip();
    importMock.mockResolvedValue({
      status: "success",
      importedSessions: [
        { sessionId: "ses_a", requestCount: 4, strategy: "none" },
        { sessionId: "ses_dup", requestCount: 2, strategy: "rename", newId: "ses_dup-1" },
      ],
    });
    await cmdImport([file, "--on-conflict", "rename"]);
    expect(importMock).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        traceDir: GLOBAL_TRACE_DIR,
        otherDir: LOCAL_TRACE_DIR,
        conflictStrategy: "rename",
        dryRun: false,
      }),
    );
    expect(logSpy).toHaveBeenCalledWith("ses_a  (4 requests, none)");
    expect(logSpy).toHaveBeenCalledWith("ses_dup -> ses_dup-1  (2 requests, rename)");
    expect(logSpy).toHaveBeenCalledWith("Imported 2 sessions.");
  });

  it("--to local imports into project storage and checks the global storage as the other root", async () => {
    const file = zip();
    importMock.mockResolvedValue({ status: "success", importedSessions: [] });
    await cmdImport([file, "--to", "local"]);
    expect(importMock).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        traceDir: LOCAL_TRACE_DIR,
        otherDir: GLOBAL_TRACE_DIR,
        conflictStrategy: "prompt",
        dryRun: false,
      }),
    );
    expect(logSpy).toHaveBeenCalledWith("Imported 0 sessions to project storage.");
  });

  it("the default destination checks the project storage as the other root", async () => {
    const file = zip();
    importMock.mockResolvedValue({ status: "success", importedSessions: [] });
    await cmdImport([file, "--to", "global"]);
    expect(importMock).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        traceDir: GLOBAL_TRACE_DIR,
        otherDir: LOCAL_TRACE_DIR,
        conflictStrategy: "prompt",
        dryRun: false,
      }),
    );
    expect(logSpy).toHaveBeenCalledWith("Imported 0 sessions.");
  });

  it("imports every file in order and summarizes each one", async () => {
    const a = zip("a.zip", "aaa");
    const b = zip("b.zip", "bbb");
    importMock.mockResolvedValue({ status: "success", importedSessions: [] });
    await cmdImport([a, b]);
    expect(importMock).toHaveBeenCalledTimes(2);
    const contents = importMock.mock.calls.map(([buffer]: [Buffer]) => buffer.toString());
    expect(contents).toEqual(["aaa", "bbb"]);
    expect(logSpy).toHaveBeenCalledWith(`${a}:`);
    expect(logSpy).toHaveBeenCalledWith(`${b}:`);
    expect(logSpy).toHaveBeenCalledWith("Imported 0 sessions from 2 files.");
    expect(errSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("reports a missing file, still imports the others and exits 1", async () => {
    const a = zip("a.zip", "aaa");
    const missing = join(tempDir, "missing.zip");
    importMock.mockResolvedValue({
      status: "success",
      importedSessions: [{ sessionId: "ses_a", requestCount: 1, strategy: "none" }],
    });
    await expect(cmdImport([a, missing])).rejects.toThrow("exit_1");
    expect(importMock).toHaveBeenCalledTimes(1);
    const [[firstBuffer]]: [[Buffer]] = importMock.mock.calls;
    expect(firstBuffer.toString()).toBe("aaa");
    expect(errSpy).toHaveBeenCalledWith(`Error: File not found: ${missing}`);
    expect(logSpy).toHaveBeenCalledWith("Imported 1 session from 1 of 2 files. 1 file failed.");
  });

  it("reports a file that fails to import and continues with the next file", async () => {
    const a = zip("a.zip", "aaa");
    const b = zip("b.zip", "bbb");
    importMock.mockRejectedValueOnce(new Error("Invalid ZIP archive")).mockResolvedValueOnce({
      status: "success",
      importedSessions: [{ sessionId: "ses_b", requestCount: 2, strategy: "none" }],
    });
    await expect(cmdImport([a, b])).rejects.toThrow("exit_1");
    expect(importMock).toHaveBeenCalledTimes(2);
    expect(errSpy).toHaveBeenCalledWith(`Error: ${a}: Invalid ZIP archive`);
    expect(logSpy).toHaveBeenCalledWith("ses_b  (2 requests, none)");
    expect(logSpy).toHaveBeenCalledWith("Imported 1 session from 1 of 2 files. 1 file failed.");
  });

  it("imports nothing from a conflicting file under the prompt strategy and exits 1", async () => {
    const a = zip("a.zip", "aaa");
    const b = zip("b.zip", "bbb");
    importMock
      .mockResolvedValueOnce({
        status: "conflict",
        conflicts: [
          {
            sessionId: "ses_dup",
            existing: { requestCount: 3, createdAt: "2026-01-01T00:00:00.000Z" },
            importing: { requestCount: 5, createdAt: "2025-01-01T00:00:00.000Z" },
          },
        ],
      })
      .mockResolvedValueOnce({
        status: "success",
        importedSessions: [{ sessionId: "ses_b", requestCount: 2, strategy: "none" }],
      });
    await expect(cmdImport([a, b])).rejects.toThrow("exit_1");
    expect(importMock).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledWith("Conflicting sessions (nothing was imported):");
    expect(logSpy).toHaveBeenCalledWith(
      "  ses_dup  existing: 3 requests since 2026-01-01T00:00:00.000Z; archive: 5 requests from 2025-01-01T00:00:00.000Z",
    );
    expect(logSpy).toHaveBeenCalledWith(
      "Re-run with --on-conflict rename|skip|overwrite to resolve.",
    );
    expect(logSpy).toHaveBeenCalledWith("ses_b  (2 requests, none)");
    expect(logSpy).toHaveBeenCalledWith(
      "Imported 1 session from 1 of 2 files. 1 file reported conflicts.",
    );
  });

  it("rejects unknown options and options without a value before importing anything", async () => {
    const file = zip();
    await expect(cmdImport([file, "--bogus"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Error: Unknown option: --bogus"));
    await expect(cmdImport([file, "--to"])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Error: Missing value for --to"));
    expect(importMock).not.toHaveBeenCalled();
  });

  it("imports each file only once", async () => {
    const file = zip();
    importMock.mockResolvedValue({ status: "success", importedSessions: [] });
    await cmdImport([file, file]);
    expect(importMock).toHaveBeenCalledTimes(1);
  });
});
