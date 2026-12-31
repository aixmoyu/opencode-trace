import { parseTimelineIndex } from "./timeline.js";
import {
  readdirSync,
  readFileSync,
  statSync,
  existsSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getTraceDir as getDefaultTraceDir } from "../paths.js";
import type { TraceRecord } from "../types.js";
import { ConfigManager, getConfigManager, hasConfigManager } from "../state/index.js";
import { TraceRecordSchema } from "../schemas/types.js";
import { isSessionId, readSessionMetadata, sessionStorage } from "./location.js";
export { readSessionMetadata } from "./location.js";
import { PARSED_CACHE_VERSION } from "../parse/index.js";
import { logger } from "../logger.js";
import { ReadCache } from "../cache/read-cache.js";

export interface StoreOptions {
  traceDir?: string;
}

export interface BothDirsOptions {
  globalDir: string;
  localDir?: string;
}

export function resolveDir(options?: StoreOptions): string {
  return options?.traceDir ?? getDefaultTraceDir();
}

const readCache = new ReadCache<string, unknown>({ maxSize: 2000, ttlMs: 5000 });

function recordCacheKey(traceDir: string, sessionId: string, seq: number): string {
  return `r:${traceDir}:${sessionId}:${seq}`;
}
function parsedCacheKey(traceDir: string, sessionId: string, seq: number): string {
  return `p:${traceDir}:${sessionId}:${seq}`;
}
function sseCacheKey(traceDir: string, sessionId: string, seq: number): string {
  return `s:${traceDir}:${sessionId}:${seq}`;
}
function sessionPrefix(traceDir: string, sessionId: string): string {
  return `:${traceDir}:${sessionId}`;
}

export function invalidateParsedCache(traceDir: string, sessionId: string, seq: number) {
  readCache.invalidate(parsedCacheKey(traceDir, sessionId, seq));
}

export function invalidateReadCacheForSeq(
  traceDir: string,
  sessionId: string,
  seq: number,
): void {
  readCache.invalidate(recordCacheKey(traceDir, sessionId, seq));
  invalidateParsedCache(traceDir, sessionId, seq);
  readCache.invalidate(sseCacheKey(traceDir, sessionId, seq));
}

export function invalidateReadCacheForSession(traceDir: string, sessionId: string): void {
  const prefix = sessionPrefix(traceDir, sessionId);
  readCache.invalidateMatching((k) => k.includes(prefix));
}

export function invalidateAllReadCache(): void {
  readCache.invalidateAll();
}

export function readCacheStats(): { size: number } {
  return { size: readCache.size() };
}

export interface SessionMeta {
  id: string;
  requestCount: number;
  createdAt: string | null;
  updatedAt: string | null;
  title?: string;
  parentID?: string;
  subSessions?: string[];
  folderPath?: string;
  scope?: "global" | "local";
  // A record file that could not be read or parsed during the listing. Its
  // timestamps are unknown, so the session's activity time is incomplete.
  unreadableRecords?: boolean;
  // A record that parsed but carries no response time. Its request may still
  // be in flight or may have been cut off, so the session cannot be shown to
  // be idle. The request time itself is known and counts as activity.
  incompleteRecords?: boolean;
}

// The last known activity of a record: its response time when it has one,
// otherwise the time of its request. The index stores `null` for the response
// of an error record, which finished without one and is complete; a record
// whose response field is absent altogether was cut off and may still be
// in flight. Only the latter leaves the session's time unverifiable.
export function recordActivity(rec: {
  requestAt?: string | null;
  responseAt?: string | null;
}): { at: string | null; complete: boolean } {
  const response = rec.responseAt ?? null;
  return { at: response ?? rec.requestAt ?? null, complete: rec.responseAt !== undefined };
}

export interface SessionMetaWithScope extends SessionMeta {
  scope: "global" | "local";
}

export interface SessionTreeNodeWithScope extends SessionMetaWithScope {
  children: SessionTreeNodeWithScope[];
}

export interface SessionTreeNode extends SessionMeta {
  children: SessionTreeNode[];
}

export interface TimelineEntry {
  seq: number;
  url: string;
  method: string;
  purpose: string;
  requestAt: string;
  responseAt: string | null;
  status: number;
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalDurationMs: number | null;
  firstChunkMs?: number;
  sourceMtimeMs?: number;
  sourceSize?: number;
  timing?: Pick<TraceRecord, "requestSentAt" | "firstTokenAt" | "lastTokenAt">;
}

export interface SessionMetadataFile {
  sessionId: string;
  title?: string;
  enabled?: boolean;
  parentID?: string;
  subSessions?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException).code;
    if (errCode === "ENOENT") {
      logger.warn("Trace directory does not exist", { dir });
    } else {
      logger.error("Failed to read directory", { dir, error: String(err) });
    }
    return [];
  }
}

function safeReaddirWithTypes(dir: string): Array<{ name: string; isDirectory: () => boolean }> {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException).code;
    if (errCode === "ENOENT") {
      logger.warn("Trace directory does not exist", { dir });
    } else {
      logger.error("Failed to read directory", { dir, error: String(err) });
    }
    return [];
  }
}

function getManagerSync(traceDir: string): ConfigManager | null {
  return hasConfigManager(traceDir) ? getConfigManager(traceDir) : null;
}

function sessionStateToMeta(session: import("../state/index.js").SessionState): SessionMeta {
  return {
    id: session.id,
    requestCount: session.requestCount,
    createdAt: session.startedAt,
    updatedAt: session.endedAt,
    title: session.title,
    parentID: session.parentID,
    subSessions: session.subSessions,
    folderPath: session.folderPath,
  };
}

export function listSessions(options?: StoreOptions): SessionMeta[] {
  const base = resolveDir(options);
  const manager = getManagerSync(base);

  if (manager) {
    return manager.listSessions().map(sessionStateToMeta);
  }

  const entries = safeReaddirWithTypes(base);
  const sessions: SessionMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isSessionId(entry.name)) continue;
      const full = join(base, entry.name);
      try {

        let title: string | undefined;
        let parentID: string | undefined;
        let folderPath: string | undefined;
        try {
          const metaPath = join(full, "metadata.json");
          const metaRaw = readFileSync(metaPath, "utf-8");
          const meta = JSON.parse(metaRaw) as {
            title?: string;
            parentID?: string;
            folderPath?: string;
          };
          title = meta.title;
          parentID = meta.parentID;
          folderPath = meta.folderPath;
        } catch {
          // no metadata, that's ok
        }

        // Fast path: read timing from timeline.ndjson
        let createdAt: string | null = null;
        let updatedAt: string | null = null;
        let requestCount = 0;
        let usedNdjson = false;
        let unreadableRecords = false;
        let incompleteRecords = false;
        const noteRecord = (rec: { requestAt?: string | null; responseAt?: string | null }) => {
          const { at, complete } = recordActivity(rec);
          if (at && (!updatedAt || at > updatedAt)) updatedAt = at;
          if (!complete) incompleteRecords = true;
        };

        const ndjsonPath = join(full, "timeline.ndjson");
        if (existsSync(ndjsonPath)) {
          try {
            const raw = readFileSync(ndjsonPath, "utf-8");
            const entries = parseTimelineIndex(raw, readdirSync(full), full);
            if (entries.length) {
              requestCount = entries.length;
              usedNdjson = true;
              for (const entry of entries) {
                if (!createdAt || entry.requestAt < createdAt) createdAt = entry.requestAt;
                noteRecord(entry);
              }
            }
          } catch {
            // ndjson unreadable, fall through to JSON file scan
          }
        }

        // Fall back to scanning JSON files when ndjson unavailable
        if (!usedNdjson) {
          const files = safeReaddir(full).filter(
            (f) => /^\d+\.json$/.test(f),
          );
          if (files.length === 0 && !readSessionMetadata(entry.name, base)) continue;
          requestCount = files.length;

          for (const f of files) {
            try {
              const raw = readFileSync(join(full, f), "utf-8");
              const rec: TraceRecord = JSON.parse(raw);
              if (!createdAt || rec.requestAt < createdAt) createdAt = rec.requestAt;
              noteRecord(rec);
            } catch (err) {
              unreadableRecords = true;
              logger.error("Failed to read record file for session listing", {
                sessionDir: full,
                file: f,
                error: String(err),
              });
            }
          }
        }

        sessions.push({
          id: entry.name,
          requestCount,
          createdAt,
          updatedAt,
          title,
          parentID,
          folderPath,
          unreadableRecords,
          incompleteRecords,
        });

    } catch (err) {
      logger.error("Failed to process session entry for listing", {
        entry: entry.name,
        traceDir: base,
        error: String(err),
      });
    }
  }

  return sessions.sort((a, b) =>
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
  );
}

export async function listSessionsAsync(options?: StoreOptions): Promise<SessionMeta[]> {
  const base = resolveDir(options);
  const manager = getManagerSync(base);

  if (manager) {
    return manager.listSessions().map(sessionStateToMeta);
  }

  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException).code;
    if (errCode === "ENOENT") {
      logger.warn("Trace directory does not exist", { dir: base });
    } else {
      logger.error("Failed to read directory", { dir: base, error: String(err) });
    }
    return [];
  }

  const sessions: SessionMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSessionId(entry.name)) continue;
    const full = join(base, entry.name);
    try {
      let title: string | undefined;
      let parentID: string | undefined;
      let folderPath: string | undefined;
      try {
        const metaPath = join(full, "metadata.json");
        const metaRaw = await readFile(metaPath, "utf-8");
        const meta = JSON.parse(metaRaw) as {
          title?: string;
          parentID?: string;
          folderPath?: string;
        };
        title = meta.title;
        parentID = meta.parentID;
        folderPath = meta.folderPath;
      } catch {
        // no metadata, that's ok
      }

      let createdAt: string | null = null;
      let updatedAt: string | null = null;
      let requestCount = 0;
      let usedNdjson = false;
      let unreadableRecords = false;
      let incompleteRecords = false;
      const noteRecord = (rec: { requestAt?: string | null; responseAt?: string | null }) => {
        const { at, complete } = recordActivity(rec);
        if (at && (!updatedAt || at > updatedAt)) updatedAt = at;
        if (!complete) incompleteRecords = true;
      };

      const ndjsonPath = join(full, "timeline.ndjson");
      try {
        const raw = await readFile(ndjsonPath, "utf-8");
        const entries = parseTimelineIndex(raw, await readdir(full), full);
        if (entries.length) {
          requestCount = entries.length;
          usedNdjson = true;
          for (const entry of entries) {
            if (!createdAt || entry.requestAt < createdAt) createdAt = entry.requestAt;
            noteRecord(entry);
          }
        }
      } catch {
        // ndjson unreadable, fall through to JSON file scan
      }

      if (!usedNdjson) {
        let files: string[];
        try {
          const dirEntries = await readdir(full);
          files = dirEntries.filter((f) => /^\d+\.json$/.test(f));
        } catch {
          files = [];
        }
        if (files.length === 0 && !readSessionMetadata(entry.name, base)) continue;
        requestCount = files.length;

        for (const f of files) {
          try {
            const raw = await readFile(join(full, f), "utf-8");
            const rec: TraceRecord = JSON.parse(raw);
            if (!createdAt || rec.requestAt < createdAt) createdAt = rec.requestAt;
            noteRecord(rec);
          } catch (err) {
            unreadableRecords = true;
            logger.error("Failed to read record file for session listing", {
              sessionDir: full,
              file: f,
              error: String(err),
            });
          }
        }
      }

      sessions.push({
        id: entry.name,
        requestCount,
        createdAt,
        updatedAt,
        title,
        parentID,
        folderPath,
        unreadableRecords,
        incompleteRecords,
      });
    } catch (err) {
      logger.error("Failed to process session entry for listing", {
        entry: entry.name,
        traceDir: base,
        error: String(err),
      });
    }
  }

  return sessions.sort((a, b) =>
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
  );
}

type Node<T> = T & { children: Node<T>[] };

function buildTree<T extends SessionMeta>(sessions: T[]): Node<T>[] {
  const nodes = new Map<string, Node<T>>();
  for (const session of sessions) nodes.set(session.id, { ...session, children: [] });
  const roots: Node<T>[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentID && nodes.get(node.parentID);
    // Keep an orphan accessible and never produce a circular API response.
    const seen = new Set([node.id]);
    let ancestor = parent;
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      ancestor = ancestor.parentID && nodes.get(ancestor.parentID);
    }
    if (!parent || ancestor) roots.push(node);
    else parent.children.push(node);
  }
  return roots.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export function listSessionsTree(options?: StoreOptions): SessionTreeNode[] {
  return buildTree(listSessions(options));
}

export function getSessionRecords(
  sessionId: string,
  options?: StoreOptions,
): TraceRecord[] {
  const sessionDir = join(resolveDir(options), sessionId);
  if (!existsSync(sessionDir)) return [];

  const files = safeReaddir(sessionDir)
    .filter((f) => /^\d+\.json$/.test(f))
    .sort((a, b) => {
      const na = parseInt(a, 10);
      const nb = parseInt(b, 10);
      return na - nb;
    });

  const records: TraceRecord[] = [];
  for (const f of files) {
    try {
      const raw = readFileSync(join(sessionDir, f), "utf-8");
      const parsed = TraceRecordSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        records.push(parsed.data);
      }
    } catch (err) {
      logger.error("Failed to read session record", {
        sessionId,
        file: f,
        error: String(err),
      });
    }
  }
  return records;
}

export async function getSessionRecordsAsync(
  sessionId: string,
  options?: StoreOptions,
): Promise<TraceRecord[]> {
  const sessionDir = join(resolveDir(options), sessionId);
  try {
    await readdir(sessionDir);
  } catch {
    return [];
  }

  let files: string[];
  try {
    const entries = await readdir(sessionDir);
    files = entries
      .filter((f) => /^\d+\.json$/.test(f))
      .sort((a, b) => {
        const na = parseInt(a, 10);
        const nb = parseInt(b, 10);
        return na - nb;
      });
  } catch {
    return [];
  }

  const records: TraceRecord[] = [];
  for (const f of files) {
    try {
      const raw = await readFile(join(sessionDir, f), "utf-8");
      const parsed = TraceRecordSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        records.push(parsed.data);
      }
    } catch (err) {
      logger.error("Failed to read session record", {
        sessionId,
        file: f,
        error: String(err),
      });
    }
  }
  return records;
}

export function getRecord(
  sessionId: string,
  recordId: number,
  options?: StoreOptions,
): TraceRecord | null {
  const traceDir = resolveDir(options);
  if (!existsSync(join(traceDir, sessionId, recordId + ".json"))) {
    invalidateReadCacheForSeq(traceDir, sessionId, recordId);
    return readRecordUncached(sessionId, recordId, traceDir);
  }
  return readCache.get(recordCacheKey(traceDir, sessionId, recordId), () =>
    readRecordUncached(sessionId, recordId, traceDir),
  ) as TraceRecord | null;
}

function readRecordUncached(
  sessionId: string,
  recordId: number,
  traceDir: string,
): TraceRecord | null {
  const filePath = join(traceDir, sessionId, `${recordId}.json`);
  try {
    const raw = readFileSync(filePath, "utf-8");
    const parsed = TraceRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch (err) {
    logger.error("Failed to read record", {
      sessionId,
      recordId,
      filePath,
      error: String(err),
    });
    return null;
  }
}

export function getSSEStream(
  sessionId: string,
  recordId: number,
  options?: StoreOptions,
): string | null {
  const traceDir = resolveDir(options);
  return readCache.get(sseCacheKey(traceDir, sessionId, recordId), () =>
    readSSEStreamUncached(sessionId, recordId, traceDir),
  ) as string | null;
}

function readSSEStreamUncached(
  sessionId: string,
  recordId: number,
  traceDir: string,
): string | null {
  const filePath = join(traceDir, sessionId, `${recordId}.sse`);
  try {
    return readFileSync(filePath, "utf-8");
  } catch (err) {
    logger.error("Failed to read SSE stream", {
      sessionId,
      recordId,
      filePath,
      error: String(err),
    });
    return null;
  }
}

export function getTraceDir(options?: StoreOptions): string {
  return resolveDir(options);
}

export function readTimelineIndex(
  sessionId: string,
  options?: StoreOptions,
): TimelineEntry[] {
  const traceDir = resolveDir(options);
  const sessionDir = join(traceDir, sessionId);
  const indexPath = join(sessionDir, "timeline.ndjson");
  if (!existsSync(indexPath)) return [];

  try {
    const entries = parseTimelineIndex(readFileSync(indexPath, "utf-8"), readdirSync(sessionDir), sessionDir);
    if (!entries.length) invalidateReadCacheForSession(traceDir, sessionId);
    return entries;
  } catch (err) {
    logger.error("Failed to read timeline index", {
      sessionId,
      indexPath,
      error: String(err),
    });
  }
  return [];
}

export function getCachedParsed(
  sessionId: string,
  seq: number,
  options?: StoreOptions,
): Record<string, unknown> | null {
  const traceDir = resolveDir(options);
  if (!existsSync(join(traceDir, sessionId, seq + ".json"))) return null;
  return readCache.get(parsedCacheKey(traceDir, sessionId, seq), () =>
    getCachedParsedUncached(sessionId, seq, traceDir),
  ) as Record<string, unknown> | null;
}

function getCachedParsedUncached(
  sessionId: string,
  seq: number,
  traceDir: string,
): Record<string, unknown> | null {
  const sessionDir = join(traceDir, sessionId);
  const cachePath = join(sessionDir, `${seq}.parsed`);
  if (!existsSync(cachePath)) return null;

  try {
    const jsonPath = join(sessionDir, `${seq}.json`);
    if (statSync(cachePath).mtimeMs < statSync(jsonPath).mtimeMs) return null;

    const raw = readFileSync(cachePath, "utf-8");
    const data = JSON.parse(raw) as Record<string, unknown>;

    // Version check: reject cache from an incompatible parser version
    if (data._pcv !== PARSED_CACHE_VERSION) return null;

    // Strip the internal version marker before returning
    const { _pcv: _, ...clean } = data;
    return clean;
  } catch (err) {
    logger.error("Failed to read parsed cache", {
      sessionId,
      seq,
      cachePath,
      error: String(err),
    });
    return null;
  }
}

function mergeSessions(
  {globalDir, localDir}: BothDirsOptions,
  global: SessionMeta[],
  local: SessionMeta[],
): SessionMetaWithScope[] {
  const sessions = new Map<string, SessionMetaWithScope>();
  for (const session of global) sessions.set(session.id, { ...session, scope: "global" });
  for (const session of local) {
    if (sessions.has(session.id) && localDir &&
        sessionStorage(session.id, globalDir, localDir) === "global") continue;
    sessions.set(session.id, { ...session, scope: "local" });
  }
  return [...sessions.values()].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export function listSessionsFromBothDirs(options: BothDirsOptions): SessionMetaWithScope[] {
  const {globalDir, localDir} = options;
  return mergeSessions(options, listSessions({ traceDir: globalDir }),
    localDir && localDir !== globalDir ? listSessions({ traceDir: localDir }) : []);
}

export function listSessionsTreeFromBothDirs(options: BothDirsOptions): SessionTreeNodeWithScope[] {
  return buildTree(listSessionsFromBothDirs(options));
}

export async function listSessionsFromBothDirsAsync(options: BothDirsOptions): Promise<SessionMetaWithScope[]> {
  const {globalDir, localDir} = options;
  const [global, local] = await Promise.all([
    listSessionsAsync({ traceDir: globalDir }),
    localDir && localDir !== globalDir ? listSessionsAsync({ traceDir: localDir }) : [],
  ]);
  return mergeSessions(options, global, local);
}

export async function listSessionsTreeFromBothDirsAsync(options: BothDirsOptions): Promise<SessionTreeNodeWithScope[]> {
  return buildTree(await listSessionsFromBothDirsAsync(options));
}
