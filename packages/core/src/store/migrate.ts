import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { safeRenameSync } from "../platform.js";
import { withStorageLocks } from "./lock.js";
import {
  fallbackFiles,
  hasPending,
  isSessionId,
  removeEmptyDirectory,
  sessionStorage,
} from "./location.js";
import { invalidateReadCacheForSession } from "./read.js";

export type MigrateTarget = "global" | "local";

export interface MigrateOptions {
  globalDir: string;
  localDir: string;
}

export interface MigratePlan {
  sessionId: string;
  source: string;
  target: string;
  targetName: MigrateTarget;
  moves: { name: string; size: number }[];
  /** Files present on both sides whose source copy is dropped in favour of the target copy. */
  keptTarget: string[];
  bytes: number;
}

export interface MigrateResult {
  sessionId: string;
  targetName: MigrateTarget;
  moved: string[];
  keptTarget: string[];
  bytes: number;
}

const DERIVED = /^(metadata\.json|timeline\.ndjson|\.storage)$/;

function list(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}

function snapshot(name: string, dir: string) {
  const stat = statSync(join(dir, name));
  return stat.isFile() ? { name, size: stat.size } : null;
}

/**
 * A split session owns records in both storages, which stops recording until
 * the records are merged into one directory. Records are merged by file name:
 * every record moves from the source into the target directory, and a record
 * that exists on both sides is a real conflict that is never resolved
 * automatically. Derived files (metadata, timeline index, storage marker) are
 * not records and never block a migration.
 */
export function planMigration(
  sessionId: string,
  targetName: MigrateTarget,
  options: MigrateOptions,
): MigratePlan {
  if (!isSessionId(sessionId)) throw new Error("Invalid session ID");
  if (resolve(options.globalDir) === resolve(options.localDir))
    throw new Error("Global and project storage are the same directory. Nothing to migrate.");
  const source = targetName === "local" ? options.globalDir : options.localDir;
  const target = targetName === "local" ? options.localDir : options.globalDir;
  const location = sessionStorage(sessionId, options.globalDir, options.localDir);
  if (location !== "split")
    throw new Error(
      location
        ? `Session ${sessionId} is already stored in ${location} storage. Nothing to migrate.`
        : `Session not found: ${sessionId}`,
    );

  const moves: MigratePlan["moves"] = [];
  const keptTarget: string[] = [];
  for (const name of list(join(source, sessionId))) {
    if (name.endsWith(".tmp")) continue;
    if (DERIVED.test(name)) {
      keptTarget.push(name);
      continue;
    }
    const targetFile = join(target, sessionId, name);
    if (existsSync(targetFile)) {
      throw Object.assign(
        new Error(
          `Both storages hold ${sessionId}/${name}. Merge the records manually before migrating.`,
        ),
        { statusCode: 409 },
      );
    }
    const entry = snapshot(name, join(source, sessionId));
    if (entry) moves.push(entry);
  }
  return {
    sessionId,
    source,
    target,
    targetName,
    moves,
    keptTarget,
    bytes: moves.reduce((sum, m) => sum + m.size, 0),
  };
}

export async function migrateSession(
  sessionId: string,
  targetName: MigrateTarget,
  options: MigrateOptions,
): Promise<MigrateResult> {
  if (!isSessionId(sessionId)) throw new Error("Invalid session ID");
  return withStorageLocks([options.globalDir, options.localDir], async () => {
    const plan = planMigration(sessionId, targetName, options);
    const { source, target } = plan;
    // Recording, recovery and fallback backups must settle before records move.
    for (const root of [source, target]) {
      if (hasPending(root, sessionId))
        throw Object.assign(
          new Error(
            `Session ${sessionId} has an unfinished record reservation. Retry after it completes.`,
          ),
          { statusCode: 409 },
        );
      if (fallbackFiles(root, sessionId).length)
        throw Object.assign(
          new Error(
            `Session ${sessionId} has unrecovered fallback records. Restart the plugin to recover them before migrating.`,
          ),
          { statusCode: 409 },
        );
    }

    const targetDir = join(target, sessionId);
    readdirSync(join(source, sessionId)); // fail early if the source vanished
    for (const name of plan.keptTarget) rmSync(join(source, sessionId, name), { force: true });
    for (const { name } of plan.moves) {
      safeRenameSync(join(source, sessionId, name), join(targetDir, name));
    }
    // The merged index would miss the moved records; readers rebuild it from source files.
    rmSync(join(targetDir, "timeline.ndjson"), { force: true });
    for (const tmp of list(targetDir))
      if (tmp.endsWith(".tmp")) rmSync(join(targetDir, tmp), { force: true });
    removeEmptyDirectory(join(source, sessionId));
    invalidateReadCacheForSession(source, sessionId);
    invalidateReadCacheForSession(target, sessionId);
    return {
      sessionId,
      targetName,
      moved: plan.moves.map((m) => m.name),
      keptTarget: plan.keptTarget,
      bytes: plan.bytes,
    };
  });
}
