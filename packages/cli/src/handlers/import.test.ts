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

function zip(name = "export.zip"): string {
  const file = join(tempDir, name);
  writeFileSync(file, Buffer.from("zip"));
  return file;
}

describe("cmdImport", () => {
  it("requires a ZIP file", async () => {
    await expect(cmdImport([])).rejects.toThrow("exit_1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Specify a ZIP export file"));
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
    expect(importMock).toHaveBeenCalledWith(expect.any(Buffer), {
      traceDir: GLOBAL_TRACE_DIR,
      localDir: LOCAL_TRACE_DIR,
      conflictStrategy: "prompt",
    });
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
    expect(importMock).toHaveBeenCalledWith(expect.any(Buffer), {
      traceDir: GLOBAL_TRACE_DIR,
      localDir: LOCAL_TRACE_DIR,
      conflictStrategy: "rename",
    });
    expect(logSpy).toHaveBeenCalledWith("ses_a  (4 requests, none)");
    expect(logSpy).toHaveBeenCalledWith("ses_dup -> ses_dup-1  (2 requests, rename)");
    expect(logSpy).toHaveBeenCalledWith("Imported 2 sessions.");
  });

  it("imports into project storage with --to local", async () => {
    const file = zip();
    importMock.mockResolvedValue({ status: "success", importedSessions: [] });
    await cmdImport([file, "--to", "local"]);
    expect(importMock).toHaveBeenCalledWith(expect.any(Buffer), {
      traceDir: LOCAL_TRACE_DIR,
      localDir: LOCAL_TRACE_DIR,
      conflictStrategy: "prompt",
    });
    expect(logSpy).toHaveBeenCalledWith("Imported 0 sessions to project storage.");
  });
});
