import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withStorageLocks } from "./lock.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmdirSync: vi.fn(fs.rmdirSync) };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "trace-lock-"));
});
afterEach(() => {
  vi.mocked(rmdirSync).mockReset();
  rmSync(root, { recursive: true, force: true });
});

it("retries transient lock cleanup failures", async () => {
  vi.mocked(rmdirSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("busy"), { code: "EACCES" });
  });
  await withStorageLocks([root], () => {});
  expect(rmdirSync).toHaveBeenCalledTimes(2);
  expect(existsSync(join(root, ".trace-lock"))).toBe(false);
});

it.each([false, true])("preserves the operation outcome on persistent EPERM (throws=%s)", async (fails) => {
  vi.mocked(rmdirSync).mockImplementation(() => {
    throw Object.assign(new Error("busy"), { code: "EPERM" });
  });
  const conflict = Object.assign(new Error("Session tree changed."), { statusCode: 409 });
  const result = withStorageLocks([root], async () => {
    if (fails) throw conflict;
    return "done";
  });
  if (fails) await expect(result).rejects.toBe(conflict);
  else await expect(result).resolves.toBe("done");
  expect(rmdirSync).toHaveBeenCalledTimes(4);
});
