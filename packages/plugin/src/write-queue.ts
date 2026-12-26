import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { logger, safeRename, store } from "@opencode-trace/core";
import { release } from "./reservation.js";
import type { TraceRecord } from "./trace.js";

export type TimelineEntry = store.TimelineEntry;

export class AsyncWriteQueue {
  private queue: Array<{
    session: string;
    seq: number;
    record: TraceRecord;
    timelineEntry?: TimelineEntry;
    traceDir: string;
    forceFallback?: boolean;
  }> = [];
  private cacheWrites = new Set<Promise<void>>();
  private writing: boolean = false;
  private closed: boolean = false;
  private defaultTraceDir: string;
  private batchSize: number;

  constructor(traceDir: string, batchSize: number = 50) {
    this.defaultTraceDir = traceDir;
    this.batchSize = batchSize;
  }

  enqueue(
    session: string,
    seq: number,
    record: TraceRecord,
    timelineEntry?: TimelineEntry,
    traceDir?: string,
  ): void {
    const targetDir = traceDir ?? this.defaultTraceDir;
    if (this.closed) {
      logger.warn("enqueue after close", { session, seq });
      this.queue.push({
        session,
        seq,
        record,
        timelineEntry,
        traceDir: targetDir,
        forceFallback: true,
      });
      if (!this.writing) {
        this.processQueue();
      }
      return;
    }
    this.queue.push({
      session,
      seq,
      record,
      timelineEntry,
      traceDir: targetDir,
    });
    if (!this.writing) {
      this.processQueue();
    }
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private async processQueue(): Promise<void> {
    this.writing = true;
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.batchSize);
      await this.writeBatch(batch);
    }
    this.writing = false;

    if (this.queue.length > 0 && !this.writing) {
      this.processQueue();
    }
  }

  async flush(): Promise<void> {
    while (this.writing || this.queue.length > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 10);
      await promise;
    }
    await Promise.allSettled(this.cacheWrites);
  }

  private async writeBatch(
    items: Array<{
      session: string;
      seq: number;
      record: TraceRecord;
      timelineEntry?: TimelineEntry;
      traceDir: string;
      forceFallback?: boolean;
    }>,
  ): Promise<void> {
    await Promise.all(
      items.map(
        ({ session, seq, record, timelineEntry, traceDir, forceFallback }) =>
          this.writeOne(
            session,
            seq,
            record,
            timelineEntry,
            traceDir,
            forceFallback,
          ),
      ),
    );
  }

  private async writeOne(
    session: string,
    seq: number,
    record: TraceRecord,
    timelineEntry: TimelineEntry | undefined,
    traceDir: string,
    forceFallback?: boolean,
  ): Promise<void> {
    try {
      if (forceFallback) {
        await this.writeFallback(
          session,
          seq,
          record,
          new Error("Queue is closed"),
          traceDir,
        );
        return;
      }
      const sessionDir = join(traceDir, session);
      await fs.mkdir(sessionDir, { recursive: true });

      const tmpPath = join(sessionDir, `${seq}.json.tmp`);
      const finalPath = join(sessionDir, `${seq}.json`);
      if (existsSync(finalPath)) throw new Error("Trace record already exists");
      await fs.writeFile(tmpPath, JSON.stringify(record, null, 2), {
        flag: "wx",
      });
      await safeRename(tmpPath, finalPath);

      if (timelineEntry) {
        try {
          const source = await fs.stat(finalPath);
          await this.appendTimeline(sessionDir, {
            ...timelineEntry,
            ...store.timelineSource(record, source),
          });
        } catch (error) {
          logger.warn("Timeline append failed", { error: String(error) });
        }
      }
    } catch (err) {
      await this.writeFallback(
        session,
        seq,
        record,
        err as Error,
        traceDir,
      ).catch((error) =>
        logger.error("Fallback write failed", { error: String(error) }),
      );
    } finally {
      release(join(traceDir, session), seq);
    }
  }
  writeParsedCache(
    session: string,
    seq: number,
    parsed: Record<string, unknown>,
    traceDir?: string,
  ): void {
    const dir = join(traceDir ?? this.defaultTraceDir, session);
    const task = (async () => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(join(dir, seq + ".parsed"), JSON.stringify(parsed), {
        flag: "wx",
      });
    })().catch(() => {
      /* cache is optional */
    });
    this.cacheWrites.add(task);
    void task.finally(() => this.cacheWrites.delete(task));
  }

  private async appendTimeline(
    sessionDir: string,
    entry: TimelineEntry,
  ): Promise<void> {
    const timelinePath = join(sessionDir, "timeline.ndjson");
    const line = JSON.stringify(entry) + "\n";
    await fs.appendFile(timelinePath, line);
  }

  private async writeFallback(
    session: string,
    seq: number,
    record: TraceRecord,
    err: Error,
    traceDir: string,
  ): Promise<void> {
    const fallbackDir = join(traceDir, "fallback");
    await fs.mkdir(fallbackDir, { recursive: true });
    const filename = `${session}-${seq}-${Date.now()}.json`;
    await fs.writeFile(
      join(fallbackDir, filename),
      JSON.stringify(
        {
          record,
          error: {
            name: err.name,
            message: err.message,
            stack: err.stack,
          },
        },
        null,
        2,
      ),
      { flag: "wx" },
    );
    logger.error("Write failed, saved to fallback", {
      filename,
      error: err.message,
    });
  }
}
