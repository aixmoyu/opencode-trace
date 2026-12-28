import { statSync, readFileSync, readdirSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, dirname, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import chokidar from "chokidar";
import {
  store,
  parse,
  query,
  transform,
  format,
  record,
  getTraceDir,
  state,
  safeRenameSync,
} from "@opencode-trace/core";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Only summarize the latest input and this step's output. Diff blocks can
// contain replayed history when a provider reformats an earlier message.
function summarizeStep({ id, parsed }: { id: number; parsed: parse.Conversation }) {
  const boundary = parsed.inputMessageCount ?? parsed.msgs.length;
  const input = parsed.msgs[boundary - 1];
  const output = parsed.msgs.slice(boundary).flatMap(msg => msg.blocks);
  const user = input?.role === "user" ? input.blocks.find(b => b.type === "text")?.text : undefined;
  let resultStart = boundary;
  while (resultStart && parsed.msgs[resultStart - 1].blocks.some(b => b.type === "tr")) resultStart--;
  const usage = parsed.usage;
  return {
    inputTokens: parse.totalInputTokens(usage),
    outputTokens: usage?.outputTokens,
    reasoning: output.find(b => b.type === "thinking")?.thinking.slice(0, 160),
    id, model: parsed.model, provider: parsed.provider,
    user: user?.slice(0, 160),
    assistant: output.find(b => b.type === "text")?.text.slice(0, 160),
    thinking: output.some(b => b.type === "thinking"),
    calls: output.flatMap(b => b.type === "tc" ? [b.name] : []),
    callArguments: output.flatMap(b => b.type === "tc" ? [b.arguments.slice(0, 140)] : []),
    // Only results at this request boundary belong on the tools lane.
    results: parsed.msgs.slice(resultStart, boundary).flatMap(msg =>
      msg.blocks.flatMap(b => b.type === "tr" ? [b.content.slice(0, 150) || b.toolCallId] : [])),
  };
}

function summarizeTimeline(sessionId: string, root: string, steps: {id: number; requestAt?: string; parsed: parse.Conversation}[]) {
  const timings = format.matchToolExecutions(steps, store.readToolExecutions(sessionId, root));
  return steps.map(step => ({
    ...summarizeStep(step),
    toolExecutions: timings.get(step.id),
  }));
}

function validateSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === "string" &&
    sessionId !== "fallback" &&
    sessionId.length > 0 &&
    sessionId.length <= 256 &&
    /^[a-zA-Z0-9_-]+$/.test(sessionId)
  );
}

function validateRecordId(recordId: string): { valid: boolean; value: number } {
  const num = parseInt(recordId, 10);
  return { valid: !isNaN(num) && num > 0 && num <= 999999, value: num };
}

function validateParams(
  reply: any,
  sessionId: string,
  recordId?: string,
): number | null {
  if (!validateSessionId(sessionId)) {
    reply.code(400);
    reply.send({ error: "Invalid session ID format" });
    return null;
  }
  if (recordId !== undefined) {
    const result = validateRecordId(recordId);
    if (!result.valid) {
      reply.code(400);
      reply.send({ error: "Invalid record ID format" });
      return null;
    }
    return result.value;
  }
  return 0;
}

export interface ViewerOptions {
  port?: number;
  traceDir?: string;
  globalDir?: string;
  localDir?: string;
  open?: boolean;
  corsOrigin?: string | string[] | RegExp | boolean;
  noListen?: boolean;
  apiKey?: string;
}

export interface ViewerInstance {
  url: string;
  close: () => Promise<void>;
  app?: FastifyInstance;
}

interface SSEClient {
  id: string;
  reply: any;
}

export async function createViewer(
  options?: ViewerOptions,
): Promise<ViewerInstance> {
  const port = options?.port ?? 3210;
  const globalDir = options?.globalDir ?? options?.traceDir ?? getTraceDir();
  const localDir = options?.localDir ?? options?.traceDir ??
    (options?.globalDir ? undefined : resolve(".opencode-trace"));
  const bothDirsOpts = { globalDir, localDir };

  await record.initStateManager(globalDir);
  const sseClients = new Set<SSEClient>();

  // SSE keep-alive heartbeat — prevents proxies from closing idle connections
  const sseKeepAlive = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.reply.raw.write(": heartbeat\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15000);

  let clientIdCounter = 0;

  function broadcastSSE(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.reply.raw.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  async function findSessionTraceDir(sessionId: string): Promise<string | null> {
    if (localDir) {
      const location = store.sessionStorage(sessionId, globalDir, localDir);
      if (location === "split") {
        throw Object.assign(new Error("Records exist in both global and project storage. Open each directory separately with --trace-dir."), { statusCode: 409 });
      }
      if (location) return location === "local" ? localDir : globalDir;
      const localMeta = store.readSessionMetadata(sessionId, localDir);
      if (localMeta) return localDir;
      const localRecords = await store.getSessionRecordsAsync(sessionId, {
        traceDir: localDir,
      });
      if (localRecords.length > 0) return localDir;
    }
    const globalMeta = store.readSessionMetadata(sessionId, globalDir);
    if (globalMeta) return globalDir;
    const globalRecords = await store.getSessionRecordsAsync(sessionId, {
      traceDir: globalDir,
    });
    if (globalRecords.length > 0) return globalDir;
    return null;
  }

  async function validateSessionAndFindDir(
    reply: any,
    sessionId: string,
  ): Promise<string | null> {
    if (!validateSessionId(sessionId)) {
      reply.code(400);
      reply.send({ error: "Invalid session ID format" });
      return null;
    }
    const sessionTraceDir = await findSessionTraceDir(sessionId);
    if (!sessionTraceDir) {
      reply.code(404);
      reply.send({ error: "Session not found" });
      return null;
    }
    return sessionTraceDir;
  }

  const app = Fastify({ logger: false });

  await app.register(cors, {
    origin: options?.corsOrigin ?? [/^https?:\/\/localhost(:\d+)?$/],
  });
  await app.register(rateLimit, {
    max: 1000,
    timeWindow: "1 minute",
    allowList: ["127.0.0.1", "::1"],
  });
  const maxZipMiB = 64;
  await app.register(multipart, { limits: { fileSize: maxZipMiB * 1024 * 1024, files: 1 } });

  const apiKey = options?.apiKey;
  if (apiKey) {
    // EventSource and downloads use the same browser session. Never render
    // the configured secret into index.html or put it in an EventSource URL.
    const cookie = "trace_" + randomUUID() + "=" + randomUUID();
    app.addHook("onRequest", async (req, reply) => {
      const path = req.routeOptions.url ?? req.url.split("?")[0];
      if (!path.startsWith("/api/")) return;
      const provided = req.headers["x-api-key"] || (req.query as { key?: string })?.key;
      const sameOrigin = !req.headers["sec-fetch-site"] || req.headers["sec-fetch-site"] === "same-origin";
      if (provided === apiKey) return;
      if (sameOrigin && req.headers.cookie?.split(/;\s*/).includes(cookie)) return;
      return reply.code(401).send({ error: "Unauthorized" });
    });
    app.post("/api/auth", async (req, reply) => {
      if (req.headers["x-api-key"] !== apiKey) return reply.code(401).send({ error: "Invalid key" });
      reply.header("Set-Cookie", cookie + "; HttpOnly; SameSite=Strict; Path=/api/" +
        (req.protocol === "https" ? "; Secure" : ""));
      return { success: true };
    });
  }

  const publicDir = join(__dirname, "public");
  if (existsSync(publicDir)) {
    await app.register(fastifyStatic, {
      root: publicDir,
      prefix: "/",
    });
  }

  app.setNotFoundHandler(async (_req, reply) => {
    const indexPath = join(publicDir, "index.html");
    if (existsSync(indexPath)) {
      const html = readFileSync(indexPath, "utf-8");
      reply.type("text/html; charset=utf-8").send(html);
    } else {
      reply.code(404).send({ error: "Not found" });
    }
  });

  app.get("/api/sessions", async (_req, reply) => {
    const sessions = await store.listSessionsFromBothDirsAsync(bothDirsOpts);
    return sessions;
  });

  app.get("/api/sessions/tree", async (_req, reply) => {
    const tree = await store.listSessionsTreeFromBothDirsAsync(bothDirsOpts);
    return tree;
  });

  app.get<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/timeline",
    async (req, reply) => {
      const { sessionId } = req.params;
      if (!validateSessionId(sessionId)) {
        reply.code(400);
        return { error: "Invalid session ID format" };
      }
      const sessionTraceDir = await findSessionTraceDir(sessionId);
      if (!sessionTraceDir) {
        reply.code(404);
        return { error: "Session not found" };
      }

      const timelineEntries = [...store.readTimelineIndex(sessionId, {
        traceDir: sessionTraceDir,
      })];

      if (timelineEntries.length > 0) {
        timelineEntries.sort((a, b) => a.seq - b.seq);
        // Build timeline records from ndjson + parsed cache (same pattern as /metadata)
        // This avoids a full JSON scan + detectAndParse for every record.
        type TLConv = ReturnType<typeof parse.detectAndParse>;
        const timelineRecords: {
          id: number;
          requestAt?: string;
          parsed: TLConv;
        }[] = [];

        for (const entry of timelineEntries) {
          const cached = store.getCachedParsed(sessionId, entry.seq, {
            traceDir: sessionTraceDir,
          });
          if (cached) {
            timelineRecords.push({
              id: entry.seq,
              requestAt: entry.requestAt,
              parsed: cached as unknown as TLConv,
            });
          } else {
            const rec = store.getRecord(sessionId, entry.seq, {
              traceDir: sessionTraceDir,
            });
            if (rec) {
              const parsed = parse.detectAndParse(rec);
              timelineRecords.push({
                id: rec.id,
                requestAt: rec.requestAt,
                parsed,
              });
              cacheParsed(sessionTraceDir, sessionId, entry.seq, parsed);
            }
          }
        }

        const timeline = query.buildSessionTimeline(
          sessionId,
          timelineRecords,
        );
        const recordMeta = summarizeTimeline(sessionId, sessionTraceDir, timelineRecords);
        return { ...timeline, recordMeta };
      }

      const ndjsonSessionDir = join(sessionTraceDir, sessionId);
      const sources = new Map<number, {mtimeMs: number; size: number}>();
      if (existsSync(ndjsonSessionDir)) {
        for (const file of readdirSync(ndjsonSessionDir)) {
          if (!/^\d+\.json$/.test(file)) continue;
          const source = statSync(join(ndjsonSessionDir, file), { throwIfNoEntry: false });
          if (source) sources.set(parseInt(file, 10), source);
        }
      }
      const records = await store.getSessionRecordsAsync(sessionId, {
        traceDir: sessionTraceDir,
      });
      const parsedRecords = records
        .map((rec) => {
          const parsed = parse.detectAndParse(rec);
          return { id: rec.id, requestAt: rec.requestAt, parsed };
        });

      // Fire-and-forget rebuild timeline.ndjson from full-parse results
      // so subsequent requests use the fast ndjson path
      const rebuilt: store.TimelineEntry[] = [];
      for (const rec of records) {
        try {
          const source = sources.get(rec.id);
          if (!source) continue;
          rebuilt.push({
            seq: rec.id,
            url: rec.request.url,
            method: rec.request.method,
            purpose: rec.purpose,
            requestAt: rec.requestAt,
            responseAt: rec.responseAt,
            status: rec.response?.status ?? 0,
            provider: parse.detectProvider(rec.request.url, rec.request.body),
            model: null,
            inputTokens: null,
            outputTokens: null,
            totalDurationMs: Date.parse(rec.responseAt) - Date.parse(rec.requestAt),
            ...store.timelineSource(rec, source),
          });
        } catch {
          // skip records that can't be serialized
        }
      }
      setImmediate(() => {
        try {
          const ids = new Set(records.map(r => r.id + ".json"));
          const files = readdirSync(ndjsonSessionDir).filter(f => /^\d+\.json$/.test(f));
          if (ids.size && files.length === ids.size && files.every(f => ids.has(f)) && rebuilt.length === files.length &&
              store.sourcesMatch(ndjsonSessionDir, rebuilt, 0)) {
            replaceIndex(ndjsonSessionDir, rebuilt.map(entry => JSON.stringify(entry)));
            store.invalidateReadCacheForSession(sessionTraceDir, sessionId);
          }
        } catch {
          // rebuild is optional
        }
      });
      const timeline = query.buildSessionTimeline(sessionId, parsedRecords);
      const recordMeta = summarizeTimeline(sessionId, sessionTraceDir, parsedRecords);
      return { ...timeline, recordMeta };
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/metadata",
    async (req, reply) => {
      const { sessionId } = req.params;
      if (!validateSessionId(sessionId)) {
        reply.code(400);
        return { error: "Invalid session ID format" };
      }
      const sessionTraceDir = await findSessionTraceDir(sessionId);
      if (!sessionTraceDir) {
        reply.code(404);
        return { error: "Session not found" };
      }

      // Read timeline.ndjson for record list + basic timing data
      const timelineEntries = store.readTimelineIndex(sessionId, {
        traceDir: sessionTraceDir,
      });

      type MetaConversation = ReturnType<typeof parse.detectAndParse>;
      interface MetaRecord {
        id: number;
        record?: import("@opencode-trace/core").TraceRecord;
        timing?: store.TimelineEntry["timing"];
        parsed: MetaConversation;
        requestAt?: string;
        responseAt?: string;
      }
      const metaRecords: MetaRecord[] = [];

      if (timelineEntries.length > 0) {
        // Use ndjson + parsed cache — no full JSON scan + parse
        for (const entry of timelineEntries) {
          const cached = store.getCachedParsed(sessionId, entry.seq, {
            traceDir: sessionTraceDir,
          });
          if (cached) {
            metaRecords.push({
              id: entry.seq,
              // Old indexes lack timing. Read the source without parsing its SSE again.
              timing: entry.timing ?? store.getRecord(sessionId, entry.seq, { traceDir: sessionTraceDir }) ?? undefined,
              parsed: cached as unknown as MetaConversation,
              requestAt: entry.requestAt,
              responseAt: entry.responseAt ?? undefined,
            });
          } else {
            const rec = store.getRecord(sessionId, entry.seq, {
              traceDir: sessionTraceDir,
            });
            if (rec) {
              const parsed = parse.detectAndParse(rec);
              metaRecords.push({ id: entry.seq, record: rec, parsed });
              cacheParsed(sessionTraceDir, sessionId, entry.seq, parsed);
            }
          }
        }
      } else {
        // No ndjson — full fallback (legacy sessions before this upgrade)
        const records = await store.getSessionRecordsAsync(sessionId, {
          traceDir: sessionTraceDir,
        });
        for (const rec of records) {
          const parsed = parse.detectAndParse(rec);
          metaRecords.push({ id: rec.id, record: rec, parsed });
          cacheParsed(sessionTraceDir, sessionId, rec.id, parsed);
        }
      }

      const filtered = metaRecords.filter(
        (r) => r.parsed.provider !== "unknown" || r.parsed.msgs.length > 0,
      );

      const sessions = await store.listSessionsFromBothDirsAsync(bothDirsOpts);
      const sessionMeta = sessions.find((s) => s.id === sessionId);

      const metadata = query.buildSessionMetadata(
        sessionId,
        filtered,
        sessionMeta?.folderPath,
        store.readToolExecutions(sessionId, sessionTraceDir),
      );

      if (sessionMeta) {
        metadata.createdAt = sessionMeta.createdAt;
        metadata.updatedAt = sessionMeta.updatedAt;
        metadata.subSessions = sessions.filter(s => s.parentID === sessionId).map(s => s.id);
        metadata.parentSession = sessionMeta.parentID ?? null;
        const parentId = metadata.parentSession;
        if (parentId) {
          const parentSessionAvailable = parentId !== sessionId && validateSessionId(parentId) &&
            sessions.some(s => s.id === parentId) &&
            (!localDir || store.sessionStorage(parentId, globalDir, localDir) !== "split");
          return { ...metadata, parentSessionAvailable };
        }
      }

      return metadata;
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/otlp",
    async ({ params: { sessionId } }, reply) => {
      const traceDir = await validateSessionAndFindDir(reply, sessionId);
      if (!traceDir) return;
      const records = await store.getSessionRecordsAsync(sessionId, { traceDir });
      reply.header("Content-Disposition", 'attachment; filename="' + sessionId + '.otlp.json"');
      return format.exportOtlp(sessionId, records, store.readToolExecutions(sessionId, traceDir));
    },
  );

  app.get<{ Params: { sessionId: string; recordId: string } }>(
    "/api/sessions/:sessionId/records/:recordId/genai",
    async ({ params: { sessionId, recordId } }, reply) => {
      const id = validateParams(reply, sessionId, recordId);
      if (id === null) return;
      const traceDir = await validateSessionAndFindDir(reply, sessionId);
      if (!traceDir) return;
      const rec = store.getRecord(sessionId, id, { traceDir });
      if (!rec) return reply.code(404).send({ error: "Record not found" });
      const cached = store.getCachedParsed(sessionId, id, { traceDir });
      const parsed = cached ? cached as unknown as parse.Conversation : parse.detectAndParse(rec);
      return format.genAiAttributes(rec, parsed, sessionId);
    },
  );

  app.get<{ Params: { sessionId: string; recordId: string } }>(
    "/api/sessions/:sessionId/records/:recordId/parsed",
    async (req, reply) => {
      const { sessionId, recordId } = req.params;
      const rid = validateParams(reply, sessionId, recordId);
      if (rid === null) return;
      const sessionTraceDir = await validateSessionAndFindDir(reply, sessionId);
      if (sessionTraceDir === null) return;

      const cached = store.getCachedParsed(sessionId, rid, {
        traceDir: sessionTraceDir,
      });
      if (cached) return cached;

      const rec = store.getRecord(sessionId, rid, {
        traceDir: sessionTraceDir,
      });
      if (!rec) {
        reply.code(404);
        return { error: "Record not found" };
      }
      const parsed = parse.detectAndParse(rec);
      cacheParsed(sessionTraceDir, sessionId, rid, parsed);
      return parsed;
    },
  );

  app.get<{ Params: { sessionId: string; recordId: string } }>(
    "/api/sessions/:sessionId/records/:recordId/usage",
    async (req, reply) => {
      const { sessionId, recordId } = req.params;
      const rid = validateParams(reply, sessionId, recordId);
      if (rid === null) return;
      const sessionTraceDir = await validateSessionAndFindDir(reply, sessionId);
      if (sessionTraceDir === null) return;
      const rec = store.getRecord(sessionId, rid, {
        traceDir: sessionTraceDir,
      });
      if (!rec) {
        reply.code(404);
        return { error: "Record not found" };
      }
      const usage = parse.extractUsage(rec);
      return usage;
    },
  );

  app.get<{ Params: { sessionId: string; recordId: string } }>(
    "/api/sessions/:sessionId/records/:recordId/latency",
    async (req, reply) => {
      const { sessionId, recordId } = req.params;
      const rid = validateParams(reply, sessionId, recordId);
      if (rid === null) return;
      const sessionTraceDir = await validateSessionAndFindDir(reply, sessionId);
      if (sessionTraceDir === null) return;
      const rec = store.getRecord(sessionId, rid, {
        traceDir: sessionTraceDir,
      });
      if (!rec) {
        reply.code(404);
        return { error: "Record not found" };
      }
      const latency = parse.extractLatency(rec);
      return latency ?? { error: "No latency data available" };
    },
  );

  app.get<{ Params: { sessionId: string; recordId: string } }>(
    "/api/sessions/:sessionId/records/:recordId/sse",
    async (req, reply) => {
      const { sessionId, recordId } = req.params;
      const rid = validateParams(reply, sessionId, recordId);
      if (rid === null) return;
      const sessionTraceDir = await validateSessionAndFindDir(reply, sessionId);
      if (sessionTraceDir === null) return;
      const sseData = store.getSSEStream(sessionId, rid, {
        traceDir: sessionTraceDir,
      });
      if (!sseData) {
        reply.code(404);
        return { error: "No SSE data found" };
      }
      const rec = store.getRecord(sessionId, rid, {
        traceDir: sessionTraceDir,
      });
      const provider = rec?.request
        ? parse.detectProvider(rec.request.url, rec.request.body)
        : null;
      let messages;
      if (provider === "anthropic") {
        messages = transform.sseAnthropicToMessages(sseData);
      } else if (provider === "openai-responses") {
        messages = transform.sseOpenaiResponsesToMessages(sseData);
      } else {
        messages = transform.sseOpenaiChatToMessages(sseData);
      }
      return { raw: sseData, messages };
    },
  );

  app.get<{ Params: { sessionId: string; recordId: string } }>(
    "/api/sessions/:sessionId/records/:recordId",
    async (req, reply) => {
      const { sessionId, recordId } = req.params;
      const rid = validateParams(reply, sessionId, recordId);
      if (rid === null) return;
      const sessionTraceDir = await validateSessionAndFindDir(reply, sessionId);
      if (sessionTraceDir === null) return;
      const rec = store.getRecord(sessionId, rid, {
        traceDir: sessionTraceDir,
      });
      if (!rec) {
        reply.code(404);
        return { error: "Record not found" };
      }
      return rec;
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId",
    async (req, reply) => {
      const { sessionId } = req.params;
      if (!validateSessionId(sessionId)) {
        reply.code(400);
        return { error: "Invalid session ID format" };
      }
      const sessionTraceDir = await findSessionTraceDir(sessionId);
      const sessions = await store.listSessionsFromBothDirsAsync(bothDirsOpts);
      const sessionMeta = sessions.find((s) => s.id === sessionId);
      if ((req.query as { summary?: string }).summary === "1" && sessionTraceDir) {
        const index = store.readTimelineIndex(sessionId, { traceDir: sessionTraceDir });
        if (index.length) {
          return {
            session: sessionMeta ?? { id: sessionId },
            records: index.map(entry => ({
              id: entry.seq, requestAt: entry.requestAt, responseAt: entry.responseAt,
              purpose: entry.purpose, request: { url: entry.url, method: entry.method },
              status: entry.status, provider: entry.provider, firstChunkMs: entry.firstChunkMs, totalDurationMs: entry.totalDurationMs,
            })),
          };
        }
      }
      const records = sessionTraceDir
        ? await store.getSessionRecordsAsync(sessionId, { traceDir: sessionTraceDir })
        : [];
      const enriched = records.map((rec) => ({
        ...rec,
        firstChunkMs: rec.firstTokenAt != null && rec.requestSentAt != null
          ? rec.firstTokenAt - rec.requestSentAt : undefined,
        status: rec.response?.status ?? 0,
        totalDurationMs: Date.parse(rec.responseAt) - Date.parse(rec.requestAt),
        provider: rec?.request
          ? parse.detectProvider(rec.request.url, rec.request.body)
          : null,
      }));
      return {
        session:
          sessionMeta ??
          ({
            id: sessionId,
            requestCount: records.length,
            createdAt: null,
            updatedAt: null,
          } as store.SessionMeta),
        records: enriched,
      };
    },
  );

  function readEnabled() {
    state.getConfigManager(globalDir).reloadConfig();
    return record.getGlobalTraceEnabled(globalDir);
  }

  app.get("/api/trace/status", async () => {
    const globalEnabled = readEnabled();
    const configError = state.getConfigManager(globalDir).configError;
    let localConfigError: string | undefined;
    if (localDir && localDir !== globalDir && existsSync(join(localDir,"config.json"))) {
      const manager = state.getConfigManager(localDir);
      manager.reloadConfig();
      localConfigError = manager.configError;
    }
    return { globalEnabled, configError, localConfigError };
  });
  for (const enabled of [true, false]) {
    app.get(enabled ? "/api/trace/enable" : "/api/trace/disable", async (_req, reply) => {
      record.setGlobalTraceEnabled(enabled, globalDir);
      const globalEnabled = readEnabled();
      if (globalEnabled !== enabled) return reply.code(500).send({ error: "Trace setting was not saved" });
      return { success: true, globalEnabled };
    });
  }

  app.get("/api/trace-dir", async (_req, reply) => {
    return { traceDir: globalDir, localDir };
  });

  app.get("/api/events", async (req, reply) => {
    const clientId = String(++clientIdCounter);
    const client: SSEClient = { id: clientId, reply };

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    reply.raw.write(`event: connected\ndata: {"clientId":"${clientId}"}\n\n`);

    sseClients.add(client);

    req.raw.on("close", () => {
      sseClients.delete(client);
    });
  });

  app.post<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/export",
    async (req, reply) => {
      try {
        const { sessionId } = req.params;
        if (!validateSessionId(sessionId)) {
          reply.code(400);
          return { error: "Invalid session ID format" };
        }
        const sessionTraceDir = await findSessionTraceDir(sessionId);
        if (!sessionTraceDir) {
          reply.code(404);
          return { error: "Session not found" };
        }
        const buffer = await store.exportSessionZip(sessionId, {
          ...bothDirsOpts, traceDir: sessionTraceDir,
        });

        reply
          .type("application/zip")
          .header(
            "Content-Disposition",
            `attachment; filename="session-${sessionId}.zip"`,
          )
          .send(buffer);
      } catch (e) {
        const err = e as Error;
        if (err.message === "Session not found") {
          reply.code(404);
          return { error: "Session not found" };
        }
        reply.code((err as Error & {statusCode?: number}).statusCode ?? 500);
        return { error: "Export failed: " + err.message, recovery: (err as Error & { recovery?: store.RecoveryPlan }).recovery };
      }
    },
  );

  app.post("/api/sessions/import", async (req, reply) => {
    try {
      const data = await req.file();
      if (!data) {
        reply.code(400);
        return { error: "No file in multipart data" };
      }

      const fileBuffer = await data.toBuffer();
      const conflictStrategy =
        (data.fields.conflictStrategy as { value: string })?.value ?? "prompt";

      const validStrategies = ["prompt", "rename", "skip", "overwrite"];
      if (!validStrategies.includes(conflictStrategy)) {
        reply.code(400);
        return {
          error: `Invalid conflict strategy: ${conflictStrategy}. Valid: ${validStrategies.join(", ")}`,
        };
      }

      const result = await store.importSessionZip(fileBuffer, {
        traceDir: globalDir, localDir,
        conflictStrategy: conflictStrategy as
          | "prompt"
          | "rename"
          | "skip"
          | "overwrite",
      });

      if (result.status === "success") {
        for (const session of result.importedSessions ?? []) {
          broadcastSSE("session:created", { sessionId: session.newId ?? session.sessionId });
        }
      }
      return result;
    } catch (e) {
      const err = e as Error;
      if (e instanceof app.multipartErrors.RequestFileTooLargeError) {
        return reply.code(413).send({ error: "ZIP exceeds the " + maxZipMiB + " MiB upload limit" });
      }
      if (err.message.startsWith("Expanded ZIP")) return reply.code(413).send({ error: err.message });
      if (err.message.includes("Invalid") || err.message.includes("No file")) {
        reply.code(400);
        return { error: err.message };
      }
      reply.code((err as Error & {statusCode?: number}).statusCode ?? 500);
      return { error: err.message };
    }
  });

  app.post<{ Params: {sessionId:string}; Body: {revision?: string} }>(
    "/api/sessions/:sessionId/quarantine", async (req, reply) => {
      const { sessionId } = req.params;
      const revision = req.body?.revision;
      if (!validateSessionId(sessionId) || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))
        return reply.code(400).send({ error: "Invalid recovery confirmation" });
      const result = await store.quarantinePending(sessionId, revision, localDir ? [globalDir, localDir] : [globalDir]);
      broadcastSSE("record:updated", { sessionId });
      return result;
    },
  );

  app.post("/api/sessions/deletion-plan", async (req, reply) => {
    const ids = (req.body as { sessionIds?: string[] })?.sessionIds;
    if (!Array.isArray(ids) || !ids.length || !ids.every(validateSessionId))
      return reply.code(400).send({ error: "Invalid session IDs" });
    const plans = [];
    for (const id of new Set(ids)) {
      const traceDir = await validateSessionAndFindDir(reply, id);
      if (!traceDir) return;
      try {
        const members = await store.lockedSessionMembers(id, { ...bothDirsOpts, traceDir }, "delete");
        plans.push({ id, traceDir, ids: members.map(m => m.id), revisions: members.map(m => m.revision), dirs: members.map(m => m.traceDir), backups: members.flatMap(m => m.backups) });
      } catch (err) {
        const problem = err as Error & { recovery?: store.RecoveryPlan };
        return reply.code(409).send({ error: problem.message, recovery: problem.recovery });
      }
    }
    return { plans };
  });

  type Confirmation = { id: string; ids: string[]; revisions: string[]; dirs?: string[]; backups?: string[]; traceDir: string };
  const missingPlan = { error: "Review the deletion plan for every selected session before deleting." };
  function confirmations(ids: string[], plans?: Confirmation[]) {
    if (!Array.isArray(plans)) return;
    const confirmed = new Map<string, Confirmation>();
    for (const plan of plans) {
      if (!plan || !validateSessionId(plan.id) || confirmed.has(plan.id) ||
          typeof plan.traceDir !== "string" || !Array.isArray(plan.ids) ||
          plan.ids[0] !== plan.id || !plan.ids.every(validateSessionId) ||
          !Array.isArray(plan.revisions) || plan.revisions.length !== plan.ids.length ||
          !plan.revisions.every(r => typeof r === "string" && /^[a-f0-9]{64}$/.test(r)) ||
          (plan.dirs !== undefined && (!Array.isArray(plan.dirs) || plan.dirs.length !== plan.ids.length)) ||
          (plan.backups !== undefined && !Array.isArray(plan.backups))) return;
      confirmed.set(plan.id, plan);
    }
    if (ids.every(id => confirmed.has(id))) return confirmed;
  }

  function deletionOptions(traceDir: string, confirmed: Confirmation) {
    if (confirmed.traceDir !== traceDir) throw new Error("Session tree changed. Review the deletion again.");
    return { ...bothDirsOpts, traceDir, expectedIds: confirmed.ids, expectedRevisions: confirmed.revisions, expectedDirs: confirmed.dirs, expectedBackups: confirmed.backups };
  }

  app.post<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/delete",
    async (req, reply) => {
      try {
        const { sessionId } = req.params;
        if (!validateSessionId(sessionId)) {
          reply.code(400);
          return { error: "Invalid session ID format" };
        }
        const sessionTraceDir = await findSessionTraceDir(sessionId);
        if (!sessionTraceDir) {
          reply.code(404);
          return { error: "Session not found" };
        }
        const plan = confirmations([sessionId], (req.body as { plans?: Confirmation[] })?.plans)?.get(sessionId);
        if (!plan) return reply.code(400).send(missingPlan);
        await store.deleteSession(sessionId, deletionOptions(sessionTraceDir, plan));
        return { success: true, sessionId };
      } catch (e) {
        const err = e as Error;
        reply.code((err as Error & {statusCode?: number}).statusCode ?? (/Conflicting|tree changed/.test(err.message) ? 409 : 500));
        return { error: err.message };
      }
    },
  );

  app.post("/api/sessions/batch-delete", async (req, reply) => {
    try {
      const body = req.body as { sessionIds?: string[]; plans?: Confirmation[] };
      if (
        !body ||
        !Array.isArray(body.sessionIds) ||
        body.sessionIds.length === 0
      ) {
        reply.code(400);
        return { error: "sessionIds must be a non-empty array" };
      }
      if (!body.sessionIds.every(validateSessionId)) return reply.code(400).send({ error: "Invalid session IDs" });
      const plans = confirmations(body.sessionIds, body.plans);
      if (!plans) return reply.code(400).send(missingPlan);
      const deleted: string[] = [];
      const errors: { sessionId: string; error: string }[] = [];
      for (const sessionId of new Set(body.sessionIds)) {
        try {
          const sessionTraceDir = await findSessionTraceDir(sessionId);
          if (sessionTraceDir) {
            await store.deleteSession(sessionId, deletionOptions(sessionTraceDir, plans.get(sessionId)!));
            deleted.push(sessionId);
          } else {
            errors.push({ sessionId, error: "Session not found" });
          }
        } catch (e) {
          errors.push({ sessionId, error: (e as Error).message });
        }
      }
      return { success: true, deleted, errors };
    } catch (e) {
      reply.code(500);
      return { error: "Batch delete failed: " + (e as Error).message };
    }
  });

  const watchDirs = [globalDir];
  if (localDir && localDir !== globalDir) {
    watchDirs.push(localDir);
  }

  const watcher = chokidar.watch(watchDirs, {
    ignored: /(\.tmp$|\.parsed$)/,
    persistent: true,
    ignoreInitial: true,
    depth: 2,
  });

  function cacheParsed(traceDir: string, sessionId: string, seq: number, parsed: ReturnType<typeof parse.detectAndParse>) {
    setImmediate(() => {
      try {
        if (!existsSync(join(traceDir, sessionId, seq + ".json"))) return;
        store.writeParsedCache(sessionId, seq, parsed as unknown as Record<string, unknown>, { traceDir });
      } catch { /* cache write is optional */ }
    });
  }

  function replaceIndex(dir: string, lines: string[]) {
    const path = join(dir, "timeline.ndjson");
    const tmp = path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, lines.length ? lines.join("\n") + "\n" : "");
      safeRenameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  for (const event of ["add", "change", "unlink"] as const) {
    watcher.on(event, (filePath: string) => {
      if (basename(filePath) === "config.json" && watchDirs.some(dir => resolve(dir) === resolve(dirname(filePath)))) {
        broadcastSSE("trace:changed", {});
        return;
      }
      const match = /^(\d+)\.json$/.exec(basename(filePath));
      const dir = dirname(filePath);
      const sessionId = basename(dir);
      const root = watchDirs.find(d => resolve(d) === resolve(dirname(dir)));
      if (!root) return;
      if (basename(filePath) === store.TOOL_SPANS_FILE) {
        broadcastSSE("record:updated", { sessionId });
        return;
      }
      if (basename(filePath) === "timeline.ndjson") {
        store.invalidateReadCacheForSession(root, sessionId);
        return;
      }
      if (!match) return;
      const seq = Number(match[1]);
      if (event === "change" || (event === "unlink" && !existsSync(filePath))) {
        try {
          rmSync(join(dir, seq + ".parsed"), { force: true });
          const path = join(dir, "timeline.ndjson");
          if (existsSync(path)) {
            const lines = readFileSync(path, "utf8").split("\n").filter(line => {
              if (!line.trim()) return false;
              try { return JSON.parse(line).seq !== seq; } catch { return false; }
            });
            replaceIndex(dir, lines);
          }
        } catch { /* the read path also checks for stale entries */ }
      }
      store.invalidateReadCacheForSeq(root, sessionId, seq);
      const name = event === "add" ? "added" : event === "change" ? "updated" : "deleted";
      broadcastSSE("record:" + name, { sessionId, seq });
    });
  }

  watcher.on("addDir", (dirPath) => {
    const sessionId = basename(dirPath);
    if (validateSessionId(sessionId)) {
      // Validate it's a real session dir (has at least one JSON file or metadata)
      if (/^\d+\.json$/.test(sessionId)) return; // not a session dir (it's a record number match)
      try {
        const files = readdirSync(dirPath);
        const hasRecord = files.some((f) => /^\d+\.json$/.test(f));
        const hasMeta = files.some((f) => f === "metadata.json");
        if (hasRecord || hasMeta) {
          for (const dir of watchDirs) {
            if (dirPath.startsWith(dir)) {
              store.invalidateReadCacheForSession(dir, sessionId);
              break;
            }
          }
          broadcastSSE("session:created", { sessionId });
        }
      } catch {
        // best-effort validation
      }
    }
  });

  watcher.on("unlinkDir", (dirPath) => {
    const sessionId = basename(dirPath);
    if (validateSessionId(sessionId)) {
      for (const dir of watchDirs) {
        if (dirPath.startsWith(dir)) {
          store.invalidateReadCacheForSession(dir, sessionId);
          break;
        }
      }
      broadcastSSE("session:deleted", { sessionId });
    }
  });

  let addr: string;
  if (options?.noListen) {
    addr = "http://localhost:0";
  } else {
    await app.listen({ port, host: apiKey ? "0.0.0.0" : "127.0.0.1" });
    addr = `http://localhost:${port}`;
  }

  if (options?.open) {
    import("node:child_process").then(({ exec }) => {
      const cmd =
        process.platform === "darwin"
          ? "open"
          : process.platform === "win32"
            ? "start"
            : "xdg-open";
      exec(`${cmd} ${addr}`);
    });
  }

  return {
    url: addr,
    app,
    close: async () => {
      clearInterval(sseKeepAlive);
      await watcher.close();
      await app.close();
    },
  };
}
