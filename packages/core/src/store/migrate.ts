import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { safeRenameSync, safeUnlink } from "../platform.js";
import { withStorageLocks } from "./lock.js";
import {
  fallbackFiles,
  hasPending,
  isSessionId,
  removeEmptyDirectory,
  sessionStorage,
} from "./location.js";
import { invalidateReadCacheForSession } from "./read.js";
import { GENERATION } from "./revision.js";

export type MigrateTarget = "global" | "local";

export interface MigrateOptions {
  globalDir: string;
  localDir: string;
}

export interface MigrateMetadataConflict {
  field: string;
  source: unknown;
  target: unknown;
  /** The side whose value survives: the target's, or the source's when it holds the global session control. */
  kept: "source" | "target";
}

export interface MigrateMetadataMerge {
  /** Source-only fields, and subSessions entries, that are written into the target metadata. */
  carried: string[];
  /** Fields that both sides define with different values. */
  conflicts: MigrateMetadataConflict[];
}

export interface MigratePlan {
  sessionId: string;
  source: string;
  target: string;
  targetName: MigrateTarget;
  moves: { name: string; size: number }[];
  /** Non-record files on the source side. The target keeps its own copy; the source copy is dropped once the records are merged. */
  keptTarget: string[];
  bytes: number;
  /** How the two metadata.json files are combined. */
  metadata: MigrateMetadataMerge;
}

export interface MigrateResult {
  sessionId: string;
  targetName: MigrateTarget;
  moved: string[];
  keptTarget: string[];
  bytes: number;
}

type Metadata = Record<string, unknown>;

interface Migration extends MigratePlan {
  /** The merged metadata to write into the target, or null when the target keeps its file as it is. */
  metadataToWrite: Metadata | null;
}

const DERIVED = new Set(["metadata.json", "timeline.ndjson", ".storage", GENERATION]);
// The plugin reads session controls from global metadata even for a local recording.
const CONTROL = new Set(["trace_enabled", "storage_preference"]);
const CROSS_DEVICE = "global and project storage are on different file systems";

function list(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}

function snapshot(name: string, dir: string) {
  const stat = statSync(join(dir, name));
  return stat.isFile() ? { name, size: stat.size } : null;
}

function refuse(message: string, statusCode = 409): never {
  throw Object.assign(new Error(message), { statusCode });
}

// The raw object is required: the metadata schema drops session controls and
// unknown fields. A file that cannot be understood must not be dropped silently.
function readMetadata(root: string, sessionId: string): Metadata | null {
  const path = join(root, sessionId, "metadata.json");
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return refuse(
      `Session ${sessionId} metadata in ${root} is not a JSON object (${(error as Error).message}). Fix or remove the file before migrating.`,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    refuse(
      `Session ${sessionId} metadata in ${root} is not a JSON object. Fix or remove the file before migrating.`,
    );
  }
  const metadata = raw as Record<string, unknown>;
  if (metadata.sessionId !== undefined && metadata.sessionId !== sessionId) {
    refuse(`Conflicting session metadata for ${sessionId} in ${root}.`);
  }
  return metadata;
}

// Target-side session information wins. Source-only fields are carried over
// and subSessions are united; any other difference is reported, never dropped.
// A session control is the one exception: the global value survives because
// that is the side the plugin reads it from.
function mergeMetadata(
  source: Metadata | null,
  target: Metadata | null,
  sourceIsGlobal: boolean,
  sessionId: string,
): Pick<Migration, "metadata" | "metadataToWrite"> {
  const carried: string[] = [];
  const conflicts: MigrateMetadataConflict[] = [];
  for (const [field, value] of Object.entries(source ?? {})) {
    if (field === "sessionId") continue;
    if (!target || !(field in target)) {
      carried.push(field);
      continue;
    }
    const current = target[field];
    if (field === "subSessions" && Array.isArray(value) && Array.isArray(current)) {
      if (value.some((child) => !current.includes(child))) carried.push(field);
      continue;
    }
    if (JSON.stringify(value) === JSON.stringify(current)) continue;
    conflicts.push({
      field,
      source: value,
      target: current,
      kept: CONTROL.has(field) && sourceIsGlobal ? "source" : "target",
    });
  }
  const keptSource = conflicts.filter((conflict) => conflict.kept === "source");
  if (!carried.length && !keptSource.length)
    return { metadata: { carried, conflicts }, metadataToWrite: null };
  const data: Metadata = { sessionId, ...target };
  for (const field of carried) {
    const value = source![field];
    const current = data[field];
    data[field] =
      Array.isArray(value) && Array.isArray(current) ? [...new Set([...current, ...value])] : value;
  }
  for (const { field } of keptSource) data[field] = source![field];
  return { metadata: { carried, conflicts }, metadataToWrite: data };
}

// Same .tmp + rename pattern as every other metadata writer.
function writeMetadata(dir: string, data: Metadata) {
  const path = join(dir, "metadata.json");
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: "wx" });
    safeRenameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

async function remove(path: string) {
  if (existsSync(path)) await safeUnlink(path);
}

function describe(error: unknown) {
  const { code, message } = error as NodeJS.ErrnoException;
  return code === "EXDEV" ? `${CROSS_DEVICE} (EXDEV)` : (code ?? message);
}

/**
 * A split session owns records in both storages, which stops recording until
 * the records are merged into one directory. Records are merged by file name:
 * every record moves from the source into the target directory, and a record
 * that exists on both sides is a real conflict that is never resolved
 * automatically. Derived files (metadata, timeline index, storage marker,
 * directory marker) are not records and never block a migration; the metadata
 * files are merged by field.
 */
function buildPlan(
  sessionId: string,
  targetName: MigrateTarget,
  options: MigrateOptions,
): Migration {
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
    if (DERIVED.has(name)) {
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
    ...mergeMetadata(
      readMetadata(source, sessionId),
      readMetadata(target, sessionId),
      source === options.globalDir,
      sessionId,
    ),
  };
}

export function planMigration(
  sessionId: string,
  targetName: MigrateTarget,
  options: MigrateOptions,
): MigratePlan {
  // `metadataToWrite` is the merged file for migrateSession to persist; a plan
  // only reports the decision, never the bytes.
  const { metadataToWrite: _merged, ...plan } = buildPlan(sessionId, targetName, options);
  return plan;
}

export async function migrateSession(
  sessionId: string,
  targetName: MigrateTarget,
  options: MigrateOptions,
): Promise<MigrateResult> {
  if (!isSessionId(sessionId)) throw new Error("Invalid session ID");
  return withStorageLocks([options.globalDir, options.localDir], async () => {
    const plan = buildPlan(sessionId, targetName, options);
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

    const sourceDir = join(source, sessionId);
    const targetDir = join(target, sessionId);
    // rename(2) cannot cross file systems. Refusing here leaves both storages
    // untouched instead of deleting the source and failing on the first record.
    const [sourceDevice, targetDevice] = [sourceDir, targetDir].map(
      (dir) => statSync(dir, { bigint: true }).dev,
    );
    if (sourceDevice !== targetDevice)
      refuse(
        `Cannot move ${sessionId}: ${CROSS_DEVICE}. Move both storages onto the same volume, or copy the session directory manually.`,
      );
    const invalidate = () => {
      invalidateReadCacheForSession(source, sessionId);
      invalidateReadCacheForSession(target, sessionId);
    };

    // Every record moves by rename, which is atomic within one file system, so
    // a record is always in exactly one storage. Nothing on the source side is
    // removed until every record and the merged metadata are in the target.
    const moved: string[] = [];
    try {
      for (const { name, size } of plan.moves) {
        safeRenameSync(join(sourceDir, name), join(targetDir, name));
        moved.push(name);
        if (statSync(join(targetDir, name)).size !== size)
          throw new Error(`${name} changed while it was moved`);
      }
      if (plan.metadataToWrite) writeMetadata(targetDir, plan.metadataToWrite);
    } catch (error) {
      const stuck: string[] = [];
      for (const name of moved.reverse()) {
        try {
          safeRenameSync(join(targetDir, name), join(sourceDir, name));
        } catch {
          stuck.push(name);
        }
      }
      invalidate();
      if (stuck.length)
        throw Object.assign(
          new Error(
            `Moving ${sessionId} failed (${describe(error)}) and ${stuck.length} record(s) could not be moved back: ${stuck.join(", ")}. Move them from ${targetDir} to ${sourceDir} before recording again.`,
          ),
          { statusCode: 500, cause: error },
        );
      throw Object.assign(
        new Error(`Moving ${sessionId} failed (${describe(error)}). No files were changed.`),
        { statusCode: 409, cause: error },
      );
    }

    // Committed: every record is in the target. Only derived files remain here.
    try {
      // Read the source metadata before its file is removed: the session
      // controls may have to stay behind in global storage (see below).
      const sourceMetadata = readMetadata(source, sessionId) ?? {};
      // The merged index would miss the moved records; readers rebuild it from the records.
      await remove(join(targetDir, "timeline.ndjson"));
      for (const tmp of list(targetDir))
        if (tmp.endsWith(".tmp")) await remove(join(targetDir, tmp));
      for (const name of plan.keptTarget) await remove(join(sourceDir, name));
      // The plugin reads the session controls (trace_enabled, storage_preference)
      // from global metadata even when the records live in project storage. A
      // migration into project storage must therefore keep those two fields in
      // the global directory; everything else has moved to the target.
      if (source === options.globalDir && target === options.localDir) {
        const controls: Metadata = {};
        for (const field of CONTROL) {
          if (sourceMetadata[field] !== undefined) controls[field] = sourceMetadata[field];
        }
        if (Object.keys(controls).length) {
          mkdirSync(sourceDir, { recursive: true });
          writeMetadata(sourceDir, controls);
        }
      }
      removeEmptyDirectory(sourceDir);
    } catch (error) {
      throw Object.assign(
        new Error(
          `Records moved to ${targetName} storage, but cleaning up ${source} failed: ${(error as Error).message}. Remove ${sourceDir} manually.`,
        ),
        { cause: error },
      );
    }
    invalidate();
    return {
      sessionId,
      targetName,
      moved: plan.moves.map((m) => m.name),
      keptTarget: plan.keptTarget,
      bytes: plan.bytes,
    };
  });
}
