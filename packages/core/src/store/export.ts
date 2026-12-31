import { GENERATION } from "./revision.js";
import { lockedSessionMembers, type TreeOptions } from "./members.js";
import { withStorageLocks } from "./lock.js";
import { fallbackFiles, hasPending, removeEmptyDirectory, isSessionId } from "./location.js";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  copyFileSync,
  constants,
  lstatSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import archiver from "archiver";
import AdmZip from "adm-zip";
import { safeRenameSync } from "../platform.js";
import { ExportManifestSchema } from "../schemas/store-types.js";
import type { StoreOptions } from "./read.js";
import {
  invalidateReadCacheForSession,
  resolveDir,
  readSessionMetadata,
  safeReaddir,
} from "./read.js";

export interface ExportManifest {
  exportedAt: string;
  mainSession: string;
  sessions: string[];
  version: string;
}

export interface ImportResult {
  status: "success" | "conflict";
  conflicts?: ConflictInfo[];
  importedSessions?: ImportedSessionInfo[];
  dryRun?: boolean;
}

export interface ConflictInfo {
  sessionId: string;
  existing: { requestCount: number; createdAt: string };
  importing: { requestCount: number; createdAt: string };
}

export interface ImportedSessionInfo {
  sessionId: string;
  requestCount: number;
  strategy: "none" | "rename" | "skip" | "overwrite";
  newId?: string;
}

export interface ImportOptions extends StoreOptions {
  // Root of the other storage location. Its sessions are never modified; they
  // only count as conflicts and are locked while the destination changes.
  otherDir?: string;
  // Former name of otherDir, kept so existing callers keep working.
  localDir?: string;
  conflictStrategy?: "prompt" | "rename" | "skip" | "overwrite";
  // Validate the archive and report what would be imported, including rename
  // targets, without writing to either storage.
  dryRun?: boolean;
  // Session IDs this import must treat as taken even when no directory holds
  // them yet. A batch that previews several archives in dry-run mode passes
  // one set to all of them, so a later preview sees the names an earlier one
  // would have claimed, exactly as the real import would.
  reservedIds?: Set<string>;
}

// Process reservations and unfinished writes do not belong to a restored session.
function transient(file: string) {
  return (
    file === GENERATION ||
    file === ".storage" ||
    /^\d+\.pending$/.test(file) ||
    file.endsWith(".tmp")
  );
}

export async function exportSessionZip(sessionId: string, options?: TreeOptions): Promise<Buffer> {
  const members = await lockedSessionMembers(sessionId, options, "export");
  for (const member of members) {
    if (member.backups.length)
      throw Object.assign(
        new Error(
          member.id +
            " has " +
            member.backups.length +
            " unrecovered fallback record(s). Restart the plugin to recover them before exporting.",
        ),
        { statusCode: 409 },
      );
  }
  const manifest: ExportManifest = {
    exportedAt: new Date().toISOString(),
    mainSession: sessionId,
    sessions: members.map((member) => member.id),
    version: "1.0",
  };

  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver("zip", { zlib: { level: 9 } });
    const chunks: Buffer[] = [];

    archive.on("warning", reject);
    archive.on("error", (err) => {
      reject(new Error("Failed to create archive: " + err.message));
    });

    archive.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    archive.on("end", () => {
      resolve(Buffer.concat(chunks));
    });

    for (const { id, traceDir, missingChildren } of members) {
      const dir = join(traceDir, id);
      const files = readdirSync(dir, { withFileTypes: true });
      if (
        !files.some((f) => f.isFile() && (f.name === "metadata.json" || /^\d+\.json$/.test(f.name)))
      ) {
        throw new Error("Missing session files for " + id);
      }
      for (const file of files) {
        if (transient(file.name)) continue;
        if (!file.isFile()) throw new Error("Unsupported session entry " + id + "/" + file.name);
        const name = "sessions/" + id + "/" + file.name;
        if (file.name === "metadata.json" && missingChildren) {
          // Repair only the archive copy so it can be imported immediately.
          const meta: ArchiveMetadata = JSON.parse(readFileSync(join(dir, file.name), "utf8"));
          meta.subSessions = meta.subSessions?.filter((child) => !missingChildren.includes(child));
          archive.append(JSON.stringify(meta, null, 2), { name });
        } else {
          archive.file(join(dir, file.name), { name });
        }
      }
    }

    archive.append(JSON.stringify(manifest, null, 2), {
      name: "manifest.json",
    });

    void archive.finalize().catch(reject);
  });
}

function occupied(root: string, id: string) {
  const dir = join(root, id);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return (
    (stat && (!stat.isDirectory() || readdirSync(dir).length > 0)) ||
    fallbackFiles(root, id).length > 0
  );
}

interface ArchiveMetadata extends Record<string, unknown> {
  parentID?: string | null;
  subSessions?: string[];
}

// Resolve explicit and implicit edges before touching destination files.
// Renaming is one-to-one. Skipping can turn a child into an independent root.
function validateRelationships(metadata: Map<string, ArchiveMetadata>, retained: Set<string>) {
  for (const id of retained) {
    const meta = metadata.get(id)!;
    const children = meta.subSessions ?? [];
    for (const child of children) {
      if (!retained.has(child)) continue;
      const childMeta = metadata.get(child)!;
      if (childMeta.parentID != null && childMeta.parentID !== id)
        throw new Error("Invalid parent for " + child);
      childMeta.parentID = id;
    }
  }
  const visited = new Set<string>();
  for (const id of retained) {
    const path = new Set<string>();
    let cursor: string | undefined = id;
    while (cursor && retained.has(cursor) && !visited.has(cursor)) {
      if (path.has(cursor))
        throw new Error("Invalid export: cyclic session relationship at " + cursor);
      path.add(cursor);
      cursor = metadata.get(cursor)?.parentID ?? undefined;
    }
    for (const member of path) visited.add(member);
  }
}

export async function importSessionZip(
  zipBuffer: Buffer,
  options?: ImportOptions,
): Promise<ImportResult> {
  const traceDir = resolveDir(options);
  const other = options?.otherDir ?? options?.localDir;
  const dryRun = options?.dryRun ?? false;
  if (!dryRun) mkdirSync(traceDir, { recursive: true });
  // A real import renames out of this directory, so it must share the
  // destination's volume; a preview only reads from it.
  const tempDir = dryRun
    ? mkdtempSync(join(tmpdir(), "opencode-trace-import-"))
    : mkdtempSync(join(traceDir, ".temp-import-"));
  const backups = new Map<string, string>();
  try {
    let zip: AdmZip;
    try {
      zip = new AdmZip(zipBuffer);
      const entries = zip.getEntries();
      if (entries.reduce((sum, entry) => sum + entry.header.size, 0) > 512 * 1024 * 1024) {
        throw new Error("Expanded ZIP exceeds 512 MiB");
      }
      zip.extractAllTo(tempDir, true);
    } catch (error) {
      if ((error as Error).message === "Expanded ZIP exceeds 512 MiB") throw error;
      throw new Error("Invalid ZIP archive", { cause: error });
    }
    const manifestPath = join(tempDir, "manifest.json");
    if (!existsSync(manifestPath)) throw new Error("Invalid export format: missing manifest.json");
    const manifest = ExportManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, "utf8")));
    if (!manifest.success) throw new Error("Invalid export manifest");
    const ids = manifest.data.sessions;
    const manifestIds = new Set(ids);
    if (
      !manifestIds.has(manifest.data.mainSession) ||
      manifestIds.size !== ids.length ||
      ids.some((id) => !isSessionId(id))
    ) {
      throw new Error("Invalid session IDs in manifest");
    }

    const metadata = new Map<string, ArchiveMetadata>();
    for (const id of ids) {
      const sessionDir = join(tempDir, "sessions", id);
      if (!existsSync(sessionDir)) throw new Error("Invalid export: missing session " + id);
      const path = join(sessionDir, "metadata.json");
      const meta = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
      if (
        !meta ||
        typeof meta !== "object" ||
        Array.isArray(meta) ||
        (meta.parentID != null && typeof meta.parentID !== "string") ||
        (meta.subSessions != null && !Array.isArray(meta.subSessions))
      ) {
        throw new Error("Invalid session metadata");
      }
      for (const child of meta.subSessions ?? []) {
        if (!manifestIds.has(child)) throw new Error("Invalid export: missing child " + child);
      }
      metadata.set(id, meta);
    }

    // Extraction and validation of the archive are independent of storage.
    // Keep conflict detection, reservation and rollback under the same locks.
    return await withStorageLocks(other ? [traceDir, other] : [traceDir], () =>
      installSessions(
        traceDir,
        other,
        options?.conflictStrategy ?? "prompt",
        tempDir,
        metadata,
        backups,
        dryRun,
        options?.reservedIds,
      ),
    );
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new Error("Invalid JSON in session archive", { cause: error });
    throw error;
  } finally {
    // Leave backups for recovery if a rollback itself failed.
    if (!backups.size) rmSync(tempDir, { recursive: true, force: true });
  }
}

function installSessions(
  traceDir: string,
  other: string | undefined,
  strategy: NonNullable<ImportOptions["conflictStrategy"]>,
  tempDir: string,
  metadata: Map<string, ArchiveMetadata>,
  backups: Map<string, string>,
  dryRun: boolean,
  reservedIds?: Set<string>,
): ImportResult {
  const source = (id: string) => join(tempDir, "sessions", id);
  // Names claimed by the earlier archives of a batch. A real import claims
  // directories as it goes; a preview cannot, so it is passed in instead.
  // The set is shared across the batch and is never rolled back.
  const reserved = reservedIds ?? new Set<string>();
  // Directories this archive created. Only these are removed when it fails.
  const created = new Set<string>();
  // Whichever storage is the destination, a session in the other one is a
  // conflict and is never written to.
  const inOther = (id: string) =>
    other && resolve(other) !== resolve(traceDir) && occupied(other, id);
  const count = (dir: string) => safeReaddir(dir).filter((f) => /^\d+\.json$/.test(f)).length;
  // A name is taken in the destination when a session holds it on disk or an
  // earlier archive of the batch claimed it. In a preview the claimed name is
  // all there is, so the decision must look at both.
  const claimed = (id: string) => reserved.has(join(traceDir, id));
  const conflicts: ConflictInfo[] = [];
  for (const [id, meta] of metadata) {
    // A copy in the destination is the one overwrite would replace, so it
    // is reported; a copy in the other storage is never written to.
    const owner =
      occupied(traceDir, id) || claimed(id) ? traceDir : inOther(id) ? other! : traceDir;
    const existing = join(owner, id);
    if (occupied(owner, id) || (owner === traceDir && claimed(id))) {
      conflicts.push({
        sessionId: id,
        existing: {
          requestCount: count(existing),
          createdAt:
            readSessionMetadata(id, owner)?.createdAt ??
            (typeof meta.createdAt === "string" ? meta.createdAt : ""),
        },
        importing: {
          requestCount: count(source(id)),
          createdAt: typeof meta.createdAt === "string" ? meta.createdAt : "",
        },
      });
    }
  }
  if (conflicts.length && strategy === "prompt") return { status: "conflict", conflicts };

  // Reserve the whole tree before rewriting references. mkdir is exclusive,
  // including when another importer has claimed a name since the prompt.
  const targets = new Map<string, string>();
  const importedSessions: ImportedSessionInfo[] = [];
  const existing = new Set(conflicts.map((c) => c.sessionId));
  const retained = new Set(
    [...metadata.keys()].filter((id) => strategy !== "skip" || !existing.has(id)),
  );
  validateRelationships(metadata, retained);
  try {
    for (const id of retained) {
      let targetId = id;
      let actual: ImportedSessionInfo["strategy"] = "none";
      if (existing.has(id) && strategy === "overwrite") {
        if (inOther(id))
          // An import never modifies the other storage.
          throw Object.assign(
            new Error(
              "Cannot overwrite session " +
                id +
                " stored in " +
                other +
                ". Only sessions in the destination storage can be overwritten." +
                " Choose rename or skip.",
            ),
            { statusCode: 409 },
          );
        const dir = join(traceDir, id);
        if (hasPending(traceDir, id) || fallbackFiles(traceDir, id).length)
          throw Object.assign(new Error("Recording or recovery in progress for " + id), {
            statusCode: 409,
          });
        if (!dryRun && !lstatSync(dir).isDirectory()) throw new Error("Invalid overwrite target");
        // A dry run leaves the session in place; it is only reported.
        if (!dryRun) {
          const backup = join(tempDir, "backup-" + id);
          safeRenameSync(dir, backup);
          backups.set(dir, backup);
        }
        actual = "overwrite";
      }
      for (let n = 1; ; n++) {
        const dir = join(traceDir, targetId);
        // In a dry run an overwritten session still occupies its directory,
        // whereas a real import has moved it to a backup first.
        const taken =
          occupied(traceDir, targetId) &&
          !(dryRun && existing.has(id) && strategy === "overwrite" && targetId === id);
        try {
          if (
            reserved.has(dir) ||
            inOther(targetId) ||
            taken ||
            (id !== targetId && metadata.has(targetId))
          ) {
            throw Object.assign(new Error("Session already exists: " + targetId), {
              code: "EEXIST",
            });
          }
          if (!dryRun) {
            if (existsSync(dir)) removeEmptyDirectory(dir);
            mkdirSync(dir);
            created.add(dir);
          }
          reserved.add(dir);
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          if (strategy !== "rename") throw Object.assign(e as Error, { statusCode: 409 });
          const suffix = "-imported" + (n === 1 ? "" : "-" + n);
          targetId = id.slice(0, 256 - suffix.length) + suffix;
          actual = "rename";
        }
      }
      targets.set(id, targetId);
      importedSessions.push({
        sessionId: id,
        requestCount: count(source(id)),
        strategy: actual,
        newId: actual === "rename" ? targetId : undefined,
      });
    }
    if (dryRun) return { status: "success", importedSessions, dryRun: true };

    // Only link sessions restored together. Skipped or external sessions must
    // not become children of a copy, or acquire new children themselves.
    for (const [id, targetId] of targets) {
      const meta = metadata.get(id)!;
      const children = meta.subSessions ?? [];
      meta.sessionId = targetId;
      meta.subSessions = children
        .filter((child) => targets.has(child))
        .map((child) => targets.get(child)!);
      meta.parentID = targets.get(meta.parentID ?? "") ?? null;
      const dir = join(traceDir, targetId);
      for (const file of readdirSync(source(id))) {
        if (file === "metadata.json" || transient(file)) continue;
        copyFileSync(join(source(id), file), join(dir, file), constants.COPYFILE_EXCL);
      }
      writeFileSync(join(dir, "metadata.json"), JSON.stringify(meta, null, 2), {
        flag: "wx",
      });
      invalidateReadCacheForSession(traceDir, targetId);
    }
    backups.clear();
    return { status: "success", importedSessions };
  } catch (error) {
    // Only what this archive created is removed. The names claimed by the
    // earlier archives of the batch are theirs, and a preview has created
    // nothing at all.
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    for (const [dir, backup] of backups) {
      safeRenameSync(backup, dir);
      backups.delete(dir);
    }
    throw error;
  }
}
