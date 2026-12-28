import {
  lstatSync,
  unlinkSync,
  rmdirSync,
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { ownerExited } from "./lock.js";
import { logger } from "../logger.js";
import { SessionMetadataFileSchema } from "../schemas/store-types.js";
import type { SessionMetadataFile } from "./read.js";
import { join, resolve } from "node:path";

function files(dir: string) {
  try {
    return readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export function fallbackFiles(dir: string, id: string) {
  if (!isSessionId(id)) return [];
  const pattern = new RegExp("^" + id + "-[0-9]+-[0-9]+[.]json$");
  return files(join(dir, "fallback"))
    .filter((name) => pattern.test(name))
    .sort();
}

// Only an exited owner with no fragments or backup can be reclaimed
// automatically. An empty legacy marker requires explicit confirmation.
export function inspectPending(
  root: string,
  id: string,
  names?: string[],
  reclaim = false,
) {
  const dir = join(root, id);
  const entries = names ?? files(dir);
  let backups: string[] | undefined;
  const fragments: string[] = [];
  const sequences: string[] = [];
  let unknownOwner = false;
  for (const name of entries) {
    const match = /^(\d+)\.pending$/.exec(name);
    if (!match) continue;
    const seq = match[1];
    const marker = join(dir, name);
    try {
      if (!lstatSync(dir).isDirectory() || !lstatSync(marker).isFile())
        return { state: "unknown", seq } as const;
      const owner = readFileSync(marker, "utf8").trim();
      if (
        owner &&
        (!/^[1-9]\d*$/.test(owner) || !Number.isSafeInteger(Number(owner)))
      )
        return { state: "unknown", seq } as const;
      if (owner && !ownerExited(Number(owner)))
        return { state: "active", seq } as const;
      backups ??= fallbackFiles(root, id);
      if (backups.some((f) => f.startsWith(id + "-" + seq + "-")))
        return { state: "backup", seq } as const;
      const parts = entries
        .filter((f) => f.startsWith(seq + ".") && f.endsWith(".tmp"))
        .sort();
      if (!owner || parts.length) {
        if (parts.some((f) => !lstatSync(join(dir, f)).isFile()))
          return { state: "unknown", seq } as const;
        fragments.push(...parts);
        sequences.push(seq);
        unknownOwner ||= !owner;
        continue;
      }
      if (reclaim) unlinkSync(marker);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        existsSync(marker)
      )
        return { state: "unknown", seq } as const;
    }
  }
  // Confirm all abandoned files together. A live owner, malformed marker or
  // backup above blocks the whole plan. Move markers only after all fragments.
  if (sequences.length) {
    sequences.sort();
    return {
      state: "recoverable",
      sequences,
      reason: unknownOwner ? "unknown" : "exited",
      files: [...fragments.sort(), ...sequences.map(seq => seq + ".pending")],
    } as const;
  }
}

export function hasPending(root: string, id: string, names?: string[]) {
  return !!inspectPending(root, id, names);
}

// Non-recursive removal is important if another writer filled the directory.
export function removeEmptyDirectory(dir: string) {
  try {
    rmdirSync(dir);
  } catch (error) {
    if (
      !["ENOTEMPTY", "EEXIST", "ENOENT"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
  }
}

// Session controls can live in global metadata even for a local recording.
// Only source records, pending reservations and backups establish ownership.
export function sessionStorage(
  id: string,
  globalDir: string,
  localDir: string,
) {
  if (
    resolve(globalDir) === resolve(localDir) ||
    !/^[a-zA-Z0-9_-]{1,256}$/.test(id)
  )
    return null;
  function owns(dir: string) {
    const names = files(join(dir, id));
    if (names.some((f) => /^\d+\.json$/.test(f)) || hasPending(dir, id, names))
      return true;
    // A reservation can finish between readdir and reading its owner.
    return (
      fallbackFiles(dir, id).length > 0 ||
      names.some(
        (f) =>
          /^\d+\.pending$/.test(f) &&
          existsSync(join(dir, id, f.replace(".pending", ".json"))),
      )
    );
  }
  const global = owns(globalDir);
  const local = owns(localDir);
  return global && local ? "split" : local ? "local" : global ? "global" : null;
}

export function isSessionId(id: string) {
  return id !== "fallback" && /^[a-zA-Z0-9_-]{1,256}$/.test(id);
}

export function readSessionMetadata(
  sessionId: string,
  traceDir: string,
): SessionMetadataFile | null {
  const sessionDir = join(traceDir, sessionId);
  const metadataPath = join(sessionDir, "metadata.json");
  if (!existsSync(metadataPath)) {
    return null;
  }
  try {
    const content = readFileSync(metadataPath, "utf-8");
    const raw = JSON.parse(content);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const parsed = SessionMetadataFileSchema.safeParse({
      ...raw,
      sessionId: raw.sessionId ?? sessionId,
      parentID: raw.parentID ?? undefined,
    });
    if (parsed.success) {
      return parsed.data;
    }
    return null;
  } catch (err) {
    logger.error("Failed to read session metadata", {
      sessionId,
      metadataPath,
      error: String(err),
    });
    return null;
  }
}
