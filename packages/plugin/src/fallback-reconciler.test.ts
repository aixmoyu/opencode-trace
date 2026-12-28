import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { FallbackReconciler } from "./fallback-reconciler.js";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  promises as fs,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface FallbackPayload {
  record: Record<string, unknown>;
  error: { name: string; message: string; stack?: string };
}

function makeFallbackPayload(seq: number): FallbackPayload {
  return {
    record: {
      id: seq,
      purpose: "fallback",
      requestAt: "2026-05-07T00:00:00Z",
      responseAt: "2026-05-07T00:00:01Z",
      request: { method: "POST", url: "https://example.com", headers: {}, body: null },
      response: { status: 200, statusText: "OK", headers: {}, body: null },
      error: null,
    },
    error: { name: "Error", message: "primary write failed" },
  };
}

async function writeFallbackFile(
  traceDir: string,
  session: string,
  seq: number,
  timestamp: number = Date.now(),
): Promise<string> {
  const fallbackDir = join(traceDir, "fallback");
  await fs.mkdir(fallbackDir, { recursive: true });
  const filename = `${session}-${seq}-${timestamp}.json`;
  const path = join(fallbackDir, filename);
  await fs.writeFile(path, JSON.stringify(makeFallbackPayload(seq), null, 2));
  return path;
}

describe("FallbackReconciler", () => {
  let tempDir: string;
  let reconciler: FallbackReconciler;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fallback-reconciler-"));
    reconciler = new FallbackReconciler(tempDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await reconciler.stop();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test.each([false, true])("resumes after source cleanup failed without duplicating a record (collision=%s)", async (collision) => {
    const dir = join(tempDir, "retry");
    await fs.mkdir(dir);
    if (collision) await fs.writeFile(join(dir, "1.json"), '{"id":1,"purpose":"original"}');
    await writeFallbackFile(tempDir, "retry", 1);
    const unlink = vi.spyOn(fs, "unlink").mockRejectedValue(
      Object.assign(new Error("locked"), { code: "EPERM" }),
    );
    expect((await reconciler.reconcile()).failed).toBe(1);
    expect(unlink).toHaveBeenCalledTimes(4);
    unlink.mockRestore();

    const target = collision ? 2 : 1;
    const path = join(dir, target + ".json");
    const first = await fs.stat(path);
    const restarted = new FallbackReconciler(tempDir);
    expect((await restarted.reconcile()).recovered).toBe(1);
    await restarted.stop();
    expect((await fs.stat(path)).mtimeMs).toBe(first.mtimeMs);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ id: target, purpose: "fallback" });
    if (collision) expect(readFileSync(join(dir, "1.json"), "utf8")).toContain("original");
    await vi.waitFor(() => {
      expect(readdirSync(dir).filter(name => /^\d+\.json$/.test(name)).sort())
        .toEqual(collision ? ["1.json", "2.json"] : ["1.json"]);
      expect(readdirSync(join(tempDir, "fallback"))).toEqual([]);
    }, { timeout: 5000 });
    expect(JSON.parse(readFileSync(join(dir, "timeline.ndjson"), "utf8")).seq).toBe(target);
  });

  test("reconcile moves a single fallback file to its session directory", async () => {
    await writeFallbackFile(tempDir, "sess-1", 7);

    const result = await reconciler.reconcile();

    expect(result.recovered).toBe(1);
    expect(result.failed).toBe(0);
    expect(existsSync(join(tempDir, "sess-1", "7.json"))).toBe(true);
  });

  test("reconcile removes the fallback file after successful move", async () => {
    const fallbackPath = await writeFallbackFile(tempDir, "sess-2", 9);

    await reconciler.reconcile();

    expect(existsSync(fallbackPath)).toBe(false);
    expect(readdirSync(join(tempDir, "fallback"))).toEqual([]);
  });

  test("reconcile preserves the record payload", async () => {
    await writeFallbackFile(tempDir, "sess-3", 11);

    await reconciler.reconcile();

    const written = JSON.parse(readFileSync(join(tempDir, "sess-3", "11.json"), "utf-8"));
    expect(written.id).toBe(11);
    expect(written.purpose).toBe("fallback");
    expect(written.request.url).toBe("https://example.com");
  });

  test("reconcile creates session directory when missing", async () => {
    await writeFallbackFile(tempDir, "new-session", 1);

    await reconciler.reconcile();

    expect(existsSync(join(tempDir, "new-session"))).toBe(true);
  });

  test("reconcile is a no-op when fallback directory does not exist", async () => {
    const result = await reconciler.reconcile();

    expect(result.recovered).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.scanned).toBe(0);
  });

  test("reconcile leaves file in fallback when destination write fails", async () => {
    const fallbackPath = await writeFallbackFile(tempDir, "stuck-session", 1);

    const writeFileSpy = vi
      .spyOn(fs, "writeFile")
      .mockImplementationOnce(async () => {
        throw new Error("write failed");
      });

    const result = await reconciler.reconcile();

    writeFileSpy.mockRestore();

    expect(result.failed).toBe(1);
    expect(existsSync(fallbackPath)).toBe(true);
  });

  test("reconcile skips files with malformed filenames", async () => {
    const fallbackDir = join(tempDir, "fallback");
    await fs.mkdir(fallbackDir, { recursive: true });
    await fs.writeFile(join(fallbackDir, "garbage.json"), "{}");
    await fs.writeFile(join(fallbackDir, "not-a-record.txt"), "nope");
    await writeFallbackFile(tempDir, "valid", 42);

    const result = await reconciler.reconcile();

    expect(result.scanned).toBe(1);
    expect(result.recovered).toBe(1);
    expect(existsSync(join(fallbackDir, "garbage.json"))).toBe(true);
    expect(existsSync(join(fallbackDir, "not-a-record.txt"))).toBe(true);
  });

  test("reconcile parses session IDs containing dashes", async () => {
    await writeFallbackFile(tempDir, "session-with-many-dashes", 100);

    const result = await reconciler.reconcile();

    expect(result.recovered).toBe(1);
    expect(existsSync(join(tempDir, "session-with-many-dashes", "100.json"))).toBe(true);
  });

  test("reconcile processes multiple files in a single pass", async () => {
    await writeFallbackFile(tempDir, "sess-a", 1, 1000);
    await writeFallbackFile(tempDir, "sess-a", 2, 2000);
    await writeFallbackFile(tempDir, "sess-b", 1, 3000);

    const result = await reconciler.reconcile();

    expect(result.scanned).toBe(3);
    expect(result.recovered).toBe(3);
    expect(existsSync(join(tempDir, "sess-a", "1.json"))).toBe(true);
    expect(existsSync(join(tempDir, "sess-a", "2.json"))).toBe(true);
    expect(existsSync(join(tempDir, "sess-b", "1.json"))).toBe(true);
  });

  test("stats() reports reconciliation counters", async () => {
    expect(reconciler.stats()).toEqual({
      runs: 0,
      recovered: 0,
      failed: 0,
    });

    await writeFallbackFile(tempDir, "stat-sess", 1);
    await reconciler.reconcile();

    expect(reconciler.stats()).toEqual({
      runs: 1,
      recovered: 1,
      failed: 0,
    });
  });

  test("start() schedules periodic reconciliation", async () => {
    const periodic = new FallbackReconciler(tempDir, { intervalMs: 40 });
    await writeFallbackFile(tempDir, "periodic", 1);

    await periodic.start();
    const runsAfterStart = periodic.stats().runs;

    await new Promise((r) => setTimeout(r, 250));

    expect(periodic.stats().runs).toBeGreaterThan(runsAfterStart);

    await writeFallbackFile(tempDir, "periodic-2", 1);
    await new Promise((r) => setTimeout(r, 100));
    await periodic.stop();

    expect(periodic.stats().recovered).toBeGreaterThanOrEqual(2);
  });

  test("stop() halts the periodic loop and waits for in-flight", async () => {
    const slow = new FallbackReconciler(tempDir, { intervalMs: 50 });
    await slow.start();
    await slow.stop();

    const runsBefore = slow.stats().runs;

    await new Promise((r) => setTimeout(r, 200));

    expect(slow.stats().runs).toBe(runsBefore);
  });
  test("reclaims a legacy orphan and an exited owner but leaves a live process alone", async () => {
    const session="recover-me";
    const dir=join(tempDir,session);
    await fs.mkdir(dir);
    for (const [seq,owner] of [[1,""],[2,"2147483647"],[3,String(process.pid)]] as const) {
      await writeFallbackFile(tempDir, session, seq);
      await fs.writeFile(join(dir,seq+".pending"),owner);
    }
    expect((await reconciler.reconcile()).recovered).toBe(2);
    expect((await reconciler.reconcile()).recovered).toBe(0);
    expect(readdirSync(dir).filter(name=>/^\d+\.json$/.test(name)).sort()).toEqual(["1.json","2.json"]);
    expect(readFileSync(join(dir,"3.pending"),"utf8")).toBe(String(process.pid));
    expect(readdirSync(join(tempDir,"fallback"))).toHaveLength(1);
  });
});
