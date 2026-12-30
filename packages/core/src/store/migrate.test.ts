import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { migrateSession, planMigration } from "./migrate.js";
import { sessionStorage } from "./location.js";
import { listSessionsFromBothDirsAsync } from "./read.js";

let globalDir: string;
let localDir: string;
let options: { globalDir: string; localDir: string };

function record(dir: string, id: string, seq: number) {
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(
    join(dir, id, `${seq}.json`),
    JSON.stringify({
      id: seq,
      requestAt: `2026-01-0${seq}T00:00:00.000Z`,
      responseAt: `2026-01-0${seq}T00:00:01.000Z`,
      request: { url: "https://x", method: "POST" },
      response: null,
      purpose: "primary",
      error: null,
    }),
  );
}

beforeEach(() => {
  globalDir = mkdtempSync(join(tmpdir(), "ot-migrate-g-"));
  localDir = mkdtempSync(join(tmpdir(), "ot-migrate-l-"));
  options = { globalDir: globalDir, localDir: localDir };
});

afterEach(() => {
  rmSync(globalDir, { recursive: true, force: true });
  rmSync(localDir, { recursive: true, force: true });
});

describe("planMigration", () => {
  it("refuses a session that is not split", async () => {
    record(globalDir, "ses_g", 1);
    expect(() => planMigration("ses_g", "local", options)).toThrow(
      "Session ses_g is already stored in global storage. Nothing to migrate.",
    );
    expect(() => planMigration("ses_missing", "local", options)).toThrow(
      "Session not found: ses_missing",
    );
  });

  it("refuses when both directories are the same", () => {
    expect(() => planMigration("ses_x", "local", { globalDir, localDir: globalDir })).toThrow(
      "Global and project storage are the same directory",
    );
  });

  it("plans to move every source record that the target lacks", () => {
    record(globalDir, "ses_s", 1);
    record(globalDir, "ses_s", 3);
    record(localDir, "ses_s", 2);
    const plan = planMigration("ses_s", "local", options);
    expect(plan.source).toBe(globalDir);
    expect(plan.target).toBe(localDir);
    expect(plan.moves.map((m) => m.name)).toEqual(["1.json", "3.json"]);
    expect(plan.bytes).toBeGreaterThan(0);
  });

  it("treats a record present on both sides as a conflict", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 1);
    expect(() => planMigration("ses_s", "local", options)).toThrow(
      "Both storages hold ses_s/1.json",
    );
  });

  it("derived files never block a migration and are dropped from the source", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(globalDir, "ses_s", "metadata.json"), "{}");
    writeFileSync(join(globalDir, "ses_s", "timeline.ndjson"), "");
    writeFileSync(join(localDir, "ses_s", "metadata.json"), '{"sessionId":"ses_s"}');
    const plan = planMigration("ses_s", "local", options);
    expect(plan.moves.map((m) => m.name)).toEqual(["1.json"]);
    expect(plan.keptTarget).toEqual(["metadata.json", "timeline.ndjson"]);
  });
});

describe("migrateSession", () => {
  it("merges the records into the target and clears the split", async () => {
    record(globalDir, "ses_s", 1);
    record(globalDir, "ses_s", 3);
    record(localDir, "ses_s", 2);
    writeFileSync(join(localDir, "ses_s", "timeline.ndjson"), "{}\n");
    expect(sessionStorage("ses_s", globalDir, localDir)).toBe("split");

    const result = await migrateSession("ses_s", "local", options);

    expect(result.moved).toEqual(["1.json", "3.json"]);
    expect(result.targetName).toBe("local");
    expect(sessionStorage("ses_s", globalDir, localDir)).toBe("local");
    expect(readdirSync(join(localDir, "ses_s")).sort()).toEqual(["1.json", "2.json", "3.json"]);
    expect(existsSync(join(globalDir, "ses_s"))).toBe(false);
  });

  it("merges into global storage and keeps the target metadata", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(globalDir, "ses_s", "metadata.json"), '{"title":"keep"}');
    writeFileSync(join(localDir, "ses_s", "metadata.json"), '{"title":"drop"}');
    await migrateSession("ses_s", "global", options);
    expect(readdirSync(join(globalDir, "ses_s")).sort()).toEqual([
      "1.json",
      "2.json",
      "metadata.json",
    ]);
    expect(readFileSync(join(globalDir, "ses_s", "metadata.json"), "utf8")).toBe(
      '{"title":"keep"}',
    );
    expect(existsSync(join(localDir, "ses_s"))).toBe(false);
  });

  it("refuses to move records while a reservation is pending", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(localDir, "ses_s", "3.pending"), "{}");
    await expect(migrateSession("ses_s", "local", options)).rejects.toThrow(
      "unfinished record reservation",
    );
    expect(existsSync(join(globalDir, "ses_s", "1.json"))).toBe(true);
  });

  it("refuses to move records while fallback backups exist", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    mkdirSync(join(localDir, "fallback"));
    writeFileSync(join(localDir, "fallback", "ses_s-2-1.json"), "{}");
    await expect(migrateSession("ses_s", "local", options)).rejects.toThrow(
      "unrecovered fallback records",
    );
    expect(existsSync(join(globalDir, "ses_s", "1.json"))).toBe(true);
  });

  it("leaves the merged session visible to the session list", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    await migrateSession("ses_s", "global", options);
    const sessions = await listSessionsFromBothDirsAsync(options);
    expect(sessions.map((s) => s.id)).toEqual(["ses_s"]);
    expect(sessions[0].requestCount).toBe(2);
  });
});
