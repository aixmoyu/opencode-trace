import { existsSync, mkdirSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { claimRecovery, release, reserve } from "./reservation.js";
import { randomUUID } from "node:crypto";
import {
  logger,
  parse,
  safeRename,
  safeUnlink,
  store,
  type TraceRecord,
} from "@opencode-trace/core";

const FILENAME_RE = /^([A-Za-z0-9_-]{1,256})-(\d+)-(\d+)\.json$/;

export interface FallbackReconcilerOptions {
  intervalMs?: number;
}

export interface ReconcileResult {
  scanned: number;
  recovered: number;
  failed: number;
}

export interface ReconcilerStats {
  runs: number;
  recovered: number;
  failed: number;
}

export class FallbackReconciler {
  private traceDir: string;
  private intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<ReconcileResult> | null = null;
  private closed: boolean = false;
  private counts: ReconcilerStats = { runs: 0, recovered: 0, failed: 0 };

  constructor(traceDir: string, options: FallbackReconcilerOptions = {}) {
    this.traceDir = traceDir;
    this.intervalMs = options.intervalMs ?? 5 * 60 * 1000;
  }

  stats(): ReconcilerStats {
    return { ...this.counts };
  }

  async start(): Promise<void> {
    if (this.timer || this.closed) return;
    await this.reconcile();
    this.timer = setInterval(() => {
      void this.reconcile();
    }, this.intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
    this.closed = true;
  }

  async reconcile(): Promise<ReconcileResult> {
    if (this.inFlight) {
      await this.inFlight;
    }

    const work = this.runOnce();
    this.inFlight = work;
    try {
      return await work;
    } finally {
      if (this.inFlight === work) {
        this.inFlight = null;
      }
    }
  }

  private async runOnce(): Promise<ReconcileResult> {
    this.counts.runs++;
    const fallbackDir = join(this.traceDir, "fallback");
    const result: ReconcileResult = { scanned: 0, recovered: 0, failed: 0 };

    let entries: string[];
    try {
      entries = await fs.readdir(fallbackDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return result;
      }
      logger.warn("FallbackReconciler: readdir failed", {
        fallbackDir,
        error: String(err),
      });
      return result;
    }

    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const match = FILENAME_RE.exec(name);
      if (!match) continue;

      result.scanned++;
      const [, session, seqStr, tsStr] = match;
      const seq = Number.parseInt(seqStr, 10);
      const firstSeenAt = Number.parseInt(tsStr, 10);

      let sourcePath = join(fallbackDir, name);
      const sessionDir = join(this.traceDir, session);
      let target = seq;
      let locked = false;
      try {
        locked = await store.withStorageLocks([this.traceDir], () => {
          // The viewer may have removed this backup since readdir.
          if (!existsSync(sourcePath)) return false;
          mkdirSync(sessionDir, { recursive: true });
          return claimRecovery(sessionDir, seq);
        });
        if (!locked) continue;
        const payload = JSON.parse(await fs.readFile(sourcePath, "utf8"));
        const record: TraceRecord = payload.record ?? payload;
        if (!record || typeof record !== "object" || !record.request)
          throw new Error("Invalid fallback record");
        record.id = seq;
        let targetPath = join(sessionDir, seq + ".json");
        let committed = false;
        if (existsSync(targetPath)) {
          const existing = await fs.readFile(targetPath, "utf8");
          try {
            committed = isDeepStrictEqual(JSON.parse(existing), record);
          } catch {
            // A damaged original still owns its sequence number.
          }
          if (!committed) {
            target = reserve(this.traceDir, session);
            // Persist the new number before publishing. If cleanup fails or
            // the host exits, the next run compares against this same file.
            const next = join(fallbackDir, session + "-" + target + "-" + tsStr + ".json");
            await safeRename(sourcePath, next);
            sourcePath = next;
            targetPath = join(sessionDir, target + ".json");
            record.id = target;
          }
        }
        if (!committed) {
          const tmp = targetPath + "." + randomUUID() + ".tmp";
          await fs.writeFile(tmp, JSON.stringify(record, null, 2), {
            flag: "wx",
          });
          await safeRename(tmp, targetPath);
        }
        await safeUnlink(sourcePath);
        try {
          const response = record.response;
          if (
            typeof response?.body === "string" &&
            response.headers?.["content-type"]?.includes("text/event-stream") &&
            !existsSync(join(sessionDir, target + ".sse"))
          ) {
            await fs.writeFile(
              join(sessionDir, target + ".sse"),
              response.body,
              { flag: "wx" },
            );
          }
          const parsed = parse.detectAndParse(record);
          if (!existsSync(join(sessionDir, target + ".parsed"))) {
            await fs.writeFile(
              join(sessionDir, target + ".parsed"),
              JSON.stringify({ ...parsed, _pcv: parse.PARSED_CACHE_VERSION }),
              { flag: "wx" },
            );
          }
          const indexed = committed && store.readTimelineIndex(session, {
            traceDir: this.traceDir,
          }).some((entry) => entry.seq === target);
          if (!indexed) await fs.appendFile(
            join(sessionDir, "timeline.ndjson"),
            JSON.stringify({
              ...store.timelineSource(record, await fs.stat(targetPath)),
              seq: target,
              purpose: record.purpose,
              requestAt: record.requestAt,
              responseAt: record.responseAt,
              method: record.request.method,
              url: record.request.url,
              status: response?.status ?? 0,
              provider: parsed.provider,
              model: parsed.model,
            }) + "\n",
          );
          store.invalidateReadCacheForSeq(this.traceDir, session, target);
        } catch (error) {
          logger.warn(
            "Recovered source record, index or cache needs rebuilding",
            { error: String(error) },
          );
        }

        result.recovered++;
        this.counts.recovered++;
        logger.info("FallbackReconciler: recovered record", {
          session,
          seq,
          firstSeenAt,
          targetPath,
        });
      } catch (err) {
        result.failed++;
        this.counts.failed++;
        logger.warn("FallbackReconciler: recovery failed", {
          session,
          seq,
          firstSeenAt,
          error: String(err),
        });
      } finally {
        if (locked) release(sessionDir, seq);
        if (target !== seq) release(sessionDir, target);
      }
    }

    return result;
  }
}
