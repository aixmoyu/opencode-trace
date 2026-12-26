import { AsyncWriteQueue, TimelineEntry } from "./write-queue.js";
import { FallbackReconciler } from "./fallback-reconciler.js";
import { redactHeaders } from "./redact.js";
import { reserve, release } from "./reservation.js";
import {
  getTraceDir,
  format,
  store,
  safeRename,
  sanitizePath,
  parse,
  logger,
} from "@opencode-trace/core";
import { ConfigManager, initConfigManager } from "@opencode-trace/core/state";
import { homedir } from "node:os";
import { join } from "node:path";
import { promises as fs } from "node:fs";
import type { TraceRecord, TraceRequest, TraceResponse } from "./trace.js";

export interface TracerConfig {
  globalDir?: string;
  localDir: string;
}

export type TraceScope = "global" | "local" | "session";
export type StorageLocation = "global" | "local";

export interface ScopeStatus {
  globalError?: string;
  localError?: string;
  globalEnabled: boolean;
  localEnabled: boolean;
  sessionEnabled: boolean | null;
  effectiveEnabled: boolean;
  storageLocation: StorageLocation | "split";
  globalDir: string;
  localDir: string;
}

interface Latency {
  requestSentAt: number;
  firstTokenAt: number | null;
  lastTokenAt: number | null;
  captureWarning?: string;
}

interface RequestMeta {
  generation?: string;
  session: string;
  seq: number;
  requestSentAt: number;
  requestAt: string;
  isStream: boolean;
  purpose: string;
  traceReq: TraceRequest;
  traceDir: string;
}

export class TracePlugin {
  private pending = new Set<Promise<void>>();
  private runningTools = new Map<string, {
    name: string;
    start: number;
    callId: string;
    parentSpanId?: string;
    wrapper?: string;
    root: string;
    generation: string;
  }>();
  private origFetch: typeof fetch;
  private writeQueue: AsyncWriteQueue;
  private reconcilers: FallbackReconciler[];
  private reconcilerStarted: boolean = false;
  private interceptorInstalled: boolean = false;
  private globalDir: string;
  private localDir: string;
  private globalConfigManager: ConfigManager | null = null;
  private localConfigManager: ConfigManager | null = null;

  constructor(config: TracerConfig) {
    if (!config.localDir) {
      throw new TypeError("TracerConfig.localDir is required");
    }
    this.globalDir = config.globalDir ?? getTraceDir(homedir());
    this.localDir = config.localDir;
    this.origFetch = globalThis.fetch;
    this.writeQueue = new AsyncWriteQueue(this.globalDir);
    this.reconcilers = [...new Set([this.globalDir, this.localDir])].map(
      (dir) => new FallbackReconciler(dir),
    );
  }

  async initStateManager(): Promise<void> {
    this.globalConfigManager = await initConfigManager(this.globalDir);
    this.localConfigManager = await initConfigManager(this.localDir);
    if (!this.reconcilerStarted) {
      await Promise.all(this.reconcilers.map((r) => r.start()));
      this.reconcilerStarted = true;
    }
  }

  getStateManager(): ConfigManager | null {
    return this.globalConfigManager;
  }

  getGlobalConfigManager(): ConfigManager | null {
    return this.globalConfigManager;
  }

  getLocalConfigManager(): ConfigManager | null {
    return this.localConfigManager;
  }

  recordedLocation(sessionId: string) {
    return store.sessionStorage(sessionId, this.globalDir, this.localDir);
  }

  private preferredStorage(sessionId?: string): StorageLocation {
    const sessionPref =
      sessionId &&
      this.globalConfigManager?.getSessionStoragePreference(sessionId);
    return (
      sessionPref ||
      this.globalConfigManager?.getStoragePreference() ||
      "global"
    );
  }

  resolveTraceDir(sessionId?: string): string {
    this.globalConfigManager?.reloadConfig();
    const storage =
      (sessionId && this.recordedLocation(sessionId)) ||
      this.preferredStorage(sessionId);
    return storage === "local" ? this.localDir : this.globalDir;
  }

  // Selection and reservation must be a single operation across hosts. The
  // pending record itself pins storage until a JSON or fallback takes over.
  private reserveRequest(session: string, auxiliary: boolean) {
    return store.withStorageLocks([this.globalDir, this.localDir], () => {
      const location = this.recordedLocation(session);
      if (location === "split") throw new Error("Trace records exist in both directories");
      const traceDir = (location ?? this.preferredStorage(session)) === "local" ? this.localDir : this.globalDir;
      const seq = reserve(traceDir, session);
      if (!auxiliary) return { traceDir, seq };
      const dir = join(traceDir, session);
      try {
        const generation = store.sessionGeneration(dir, true);
        if (!generation) throw new Error("Cannot verify trace session");
        return { traceDir, seq, generation };
      } catch (error) {
        release(dir, seq);
        throw error;
      }
    });
  }

  // Auxiliary responses may arrive after the model execution has ended.
  // Reclaim the original slot only in the original recording.
  async resumeAuxiliary(meta: RequestMeta, generation: string) {
    return store.withStorageLocks([this.globalDir, this.localDir], () => {
      const { traceDir, session, seq } = meta;
      const location = this.recordedLocation(session);
      if (location === "split" || (location && (location === "local" ? this.localDir : this.globalDir) !== traceDir)) return false;
      if (store.sessionGeneration(join(traceDir, session)) !== generation) return false;
      meta.seq = reserve(traceDir, session, seq);
      return true;
    });
  }

  async beginTool(session: string, callId: string, name: string, messageId?: string, codeMode = false) {
    if (!session || session === "fallback" || !/^[a-zA-Z0-9_-]{1,256}$/.test(session) || !callId || !name) return;
    const key = JSON.stringify([session, messageId, callId]);
    this.runningTools.delete(key);
    try {
      if (!this.shouldRecord(session)) return;
      const start = Date.now();
      const recording = await store.withStorageLocks([this.globalDir, this.localDir], () => {
        const location = this.recordedLocation(session);
        if (!location || location === "split") return;
        const root = location === "local" ? this.localDir : this.globalDir;
        const generation = store.sessionGeneration(join(root, session), true);
        return generation ? { root, generation } : undefined;
      });
      if (!recording) return;
      // V1 may omit the after hook on interruption. Bound unfinished entries.
      if (this.runningTools.size >= 4096) this.runningTools.delete(this.runningTools.keys().next().value!);
      // V2 identifies a Code Mode subcall by message, not by the HTTP
      // provider's call ID. Do not guess between concurrent execute wrappers.
      const group = messageId && session + ":" + messageId;
      const parents = group && codeMode
        ? [...this.runningTools.values()].filter(t => t.wrapper === group && t.generation === recording.generation)
        : [];
      this.runningTools.set(key, {
        name, callId, start, ...recording,
        wrapper: name === "execute" && !codeMode ? group : undefined,
        parentSpanId: parents.length === 1 ? format.toolSpanId(session, parents[0]) : undefined,
      });
    } catch (error) {
      logger.warn("Trace tool start failed", { error: String(error) });
    }
  }

  async endTool(session: string, callId: string, failed = false, end = Date.now(), messageId?: string) {
    const key = JSON.stringify([session, messageId, callId]);
    const tool = this.runningTools.get(key);
    if (!tool) return;
    this.runningTools.delete(key);
    try {
      if (!Number.isSafeInteger(end) || end < tool.start || !this.shouldRecord(session)) return;
      await store.withStorageLocks([this.globalDir, this.localDir], () => {
        const location = this.recordedLocation(session);
        if (!location || location === "split") return;
        const root = location === "local" ? this.localDir : this.globalDir;
        if (root !== tool.root || store.sessionGeneration(join(root, session)) !== tool.generation) return;
        store.appendToolExecution(session, root, {
          name: tool.name, start: tool.start, callId, end, failed,
        }, tool.parentSpanId);
      });
    } catch (error) {
      logger.warn("Trace tool completion failed", { error: String(error) });
    }
  }

  managerForDir(dir: string) {
    return dir === this.localDir
      ? this.localConfigManager
      : this.globalConfigManager;
  }

  shouldRecord(sessionId?: string): boolean {
    if (!this.globalConfigManager) return true;
    this.globalConfigManager.reloadConfig();
    this.localConfigManager?.reloadConfig();

    const globalEnabled =
      this.globalConfigManager.getGlobalState("global_trace_enabled") ===
      "true";
    if (globalEnabled) return true;

    if (this.localConfigManager) {
      const localEnabled =
        this.localConfigManager.getGlobalState("global_trace_enabled") ===
        "true";
      if (localEnabled) return true;
    }

    if (!sessionId) return false;

    return this.globalConfigManager.getSessionEnabled(sessionId) ?? false;
  }

  getScopeStatus(sessionId?: string): ScopeStatus {
    const effectiveEnabled = this.shouldRecord(sessionId);
    const globalEnabled = this.globalConfigManager
      ? this.globalConfigManager.getGlobalState("global_trace_enabled") ===
        "true"
      : false;

    const localEnabled = this.localConfigManager
      ? this.localConfigManager.getGlobalState("global_trace_enabled") ===
        "true"
      : false;

    const sessionEnabled =
      sessionId && this.globalConfigManager
        ? this.globalConfigManager.getSessionEnabled(sessionId)
        : null;

    const storageLocation =
      (sessionId && this.recordedLocation(sessionId)) ||
      this.preferredStorage(sessionId);

    return {
      globalEnabled,
      localEnabled,
      globalError: this.globalConfigManager?.configError,
      localError: this.localConfigManager?.configError,
      sessionEnabled,
      effectiveEnabled: effectiveEnabled && storageLocation !== "split",
      storageLocation,
      globalDir: this.globalDir,
      localDir: this.localDir,
    };
  }

  async tracedFetch(
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
    origFetch?: typeof globalThis.fetch,
  ): Promise<Response> {
    const delegate = origFetch ?? this.origFetch;
    const req = this.parseRequest(input, init);
    if (!req) return delegate(input, init);

    const meta = await this.captureRequestMeta(req);
    if (!meta) return delegate(req);

    let res: Response;
    try {
      res = await delegate(req);
    } catch (err) {
      const error =
        err instanceof Error
          ? { message: err.message, stack: this.sanitizeStackTrace(err.stack) }
          : { message: String(err) };
      const record = this.createTraceRecord(
        meta.seq,
        meta.purpose,
        meta.requestAt,
        meta.traceReq,
        null,
        error,
        { requestSentAt: meta.requestSentAt },
      );
      const timelineEntry = this.buildTimelineEntry(
        meta.session,
        meta.seq,
        meta.purpose,
        meta.requestAt,
        meta.traceReq,
        null,
        error,
      );
      await this.writeQueue.enqueue(
        meta.session,
        meta.seq,
        record,
        timelineEntry,
        meta.traceDir,
      );
      this.writeParsedCacheAsync(meta.session, meta.seq, record, meta.traceDir);
      throw err;
    }

    return this.captureResponse(meta, res);
  }

  async captureResponse(meta: RequestMeta, res: Response): Promise<Response> {
    const contentType = res.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    const stream =
      !!res.body &&
      (contentType === "text/event-stream" || (!contentType && meta.isStream));
    const latencyMeta: Latency | undefined = stream
      ? {
          requestSentAt: meta.requestSentAt,
          firstTokenAt: null,
          lastTokenAt: null,
        }
      : undefined;
    if (latencyMeta) {
      res = await this.wrapStreamResponse(
        res,
        meta.requestSentAt,
        meta.session,
        meta.seq,
        meta.traceDir,
        latencyMeta,
      );
    }

    const pending = this.recordResponse(
      meta.session,
      meta.seq,
      meta.purpose,
      meta.requestAt,
      meta.traceReq,
      res,
      latencyMeta,
      meta.traceDir,
    );

    this.pending.add(pending);
    void pending.finally(() => this.pending.delete(pending));
    return res;
  }

  private getSessionId(req: Request): string | undefined {
    return (
      req.headers.get("x-opencode-session") ??
      req.headers.get("x-session-affinity") ??
      req.headers.get("session_id") ??
      undefined
    );
  }

  private parseBody(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return text || null;
    }
  }

  private headersToObject(headers: Headers): Record<string, string> {
    const obj: Record<string, string> = {};
    headers.forEach((value, key) => {
      obj[key] = value;
    });
    return obj;
  }

  private classifyPurpose(raw: unknown): string {
    if (
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      Array.isArray((raw as any).tools) &&
      (raw as any).tools.length > 0
    )
      return "";
    return "[meta]";
  }

  private parseRequest(
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Request | null {
    try {
      return new Request(input, init);
    } catch {
      return null;
    }
  }

  async captureRequestMeta(
    req: Request,
    session = this.getSessionId(req),
    kind?: string,
  ): Promise<RequestMeta | null> {
    if (!session || !/^[a-zA-Z0-9_-]{1,256}$/.test(session)) return null;

    if (!this.shouldRecord(session)) return null;

    let traceDir: string;
    let seq: number;
    let generation: string | undefined;
    try {
      ({ traceDir, seq, generation } = await this.reserveRequest(session, kind === "title" || kind === "generate"));
    } catch (error) {
      logger.warn("Unable to reserve a trace record", { error: String(error) });
      return null;
    }

    const requestSentAt = performance.now();
    const requestAt = new Date().toISOString();

    let reqBodyText = "";
    try {
      reqBodyText = await req.clone().text();
    } catch (err) {
      logger.error("Failed to clone request body", {
        url: req.url,
        error: String(err),
      });
    }
    const reqBody = this.parseBody(reqBodyText);

    const isStream =
      typeof reqBody === "object" &&
      reqBody !== null &&
      "stream" in reqBody &&
      reqBody.stream === true;

    const purpose = kind ?? this.classifyPurpose(reqBody);

    const traceReq = {
      method: req.method,
      url: req.url,
      headers: redactHeaders(this.headersToObject(req.headers)),
      body: reqBody,
    };

    return {
      session,
      seq,
      generation,
      requestSentAt,
      requestAt,
      isStream,
      purpose,
      traceReq,
      traceDir,
    };
  }

  private async wrapStreamResponse(
    res: Response,
    requestSentAt: number,
    session: string,
    seq: number,
    traceDir: string,
    latency: Latency = { requestSentAt, firstTokenAt: null, lastTokenAt: null },
  ): Promise<Response> {
    const dir = join(traceDir, session);
    const tmp = join(dir, seq + ".sse.tmp");
    const final = join(dir, seq + ".sse");
    const warn = (message: string, error: unknown) => {
      latency.captureWarning = message;
      logger.error(message, { seq, error: String(error) });
    };
    let file: Awaited<ReturnType<typeof fs.open>>;
    try {
      await fs.mkdir(dir, { recursive: true });
      file = await fs.open(tmp, "wx");
    } catch (error) {
      warn("Failed to open SSE file", error);
      return res;
    }
    const reader = res.body!.getReader();
    let closed = false;
    let bytes = 0;
    async function finish(success: boolean) {
      if (closed) return;
      closed = true;
      try {
        await file.close();
        if (success && bytes && !latency.captureWarning)
          await safeRename(tmp, final);
      } catch (error) {
        warn("Failed to finalize SSE file", error);
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            latency.lastTokenAt = performance.now();
            await finish(true);
            controller.close();
            return;
          }
          latency.firstTokenAt ??= performance.now();
          if (!latency.captureWarning) {
            try {
              const result = await file.write(value);
              if (result.bytesWritten !== value.byteLength)
                throw new Error("Incomplete SSE write");
              bytes += value.byteLength;
            } catch (error) {
              warn("Failed to write SSE chunk", error);
            }
          }
          controller.enqueue(value);
        } catch (error) {
          await finish(false);
          controller.error(error);
        }
      },
      async cancel(reason) {
        await finish(false);
        await reader.cancel(reason);
      },
    });
    const wrapped = new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    return Object.assign(wrapped, { __latencyMeta: latency });
  }

  private async recordResponse(
    session: string,
    seq: number,
    purpose: string,
    requestAt: string,
    traceReq: TraceRequest,
    res: Response,
    latencyMeta?: Latency,
    traceDir?: string,
  ): Promise<void> {
    const dir = traceDir ?? this.globalDir;
    try {
      const resBodyText = await res.clone().text();
      const resBody = this.parseBody(resBodyText);
      const traceRes = {
        status: res.status,
        statusText: res.statusText,
        headers: redactHeaders(this.headersToObject(res.headers)),
        body: resBody,
      };
      const normalizedLatency = latencyMeta
        ? {
            requestSentAt: latencyMeta.requestSentAt,
            firstTokenAt: latencyMeta.firstTokenAt ?? undefined,
            lastTokenAt: latencyMeta.lastTokenAt ?? undefined,
          }
        : undefined;
      const record = this.createTraceRecord(
        seq,
        purpose,
        requestAt,
        traceReq,
        traceRes,
        null,
        normalizedLatency,
      );
      if (latencyMeta?.captureWarning)
        record.captureWarning = latencyMeta.captureWarning;
      const timelineEntry = this.buildTimelineEntry(
        session,
        seq,
        purpose,
        requestAt,
        traceReq,
        traceRes,
        null,
      );
      await this.writeQueue.enqueue(session, seq, record, timelineEntry, dir);
      this.writeParsedCacheAsync(session, seq, record, dir);
    } catch (err) {
      const error =
        err instanceof Error
          ? { message: err.message, stack: this.sanitizeStackTrace(err.stack) }
          : { message: String(err) };
      const normalizedLatency = latencyMeta
        ? {
            requestSentAt: latencyMeta.requestSentAt,
            firstTokenAt: latencyMeta.firstTokenAt ?? undefined,
            lastTokenAt: latencyMeta.lastTokenAt ?? undefined,
          }
        : undefined;
      const record = this.createTraceRecord(
        seq,
        purpose,
        requestAt,
        traceReq,
        null,
        error,
        normalizedLatency,
      );
      if (latencyMeta?.captureWarning)
        record.captureWarning = latencyMeta.captureWarning;
      const timelineEntry = this.buildTimelineEntry(
        session,
        seq,
        purpose,
        requestAt,
        traceReq,
        null,
        error,
      );
      await this.writeQueue.enqueue(session, seq, record, timelineEntry, dir);
      this.writeParsedCacheAsync(session, seq, record, dir);
    }
  }

  private buildTimelineEntry(
    _session: string,
    seq: number,
    purpose: string,
    requestAt: string,
    traceReq: TraceRequest,
    traceRes: TraceResponse | null,
    error: { message: string; stack?: string } | null,
  ): TimelineEntry {
    const responseAt = new Date().toISOString();
    const requestTime = new Date(requestAt).getTime();
    const responseTime = new Date(responseAt).getTime();
    const totalDurationMs = responseTime - requestTime;

    let provider: string | null = null;
    let model: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    if (
      traceRes?.body &&
      typeof traceRes.body === "object" &&
      traceRes.body !== null
    ) {
      const body = traceRes.body as Record<string, unknown>;
      if (typeof body.model === "string") model = body.model;
      if (body.usage && typeof body.usage === "object") {
        const usage = body.usage as Record<string, unknown>;
        if (typeof usage.input_tokens === "number")
          inputTokens = usage.input_tokens;
        if (typeof usage.output_tokens === "number")
          outputTokens = usage.output_tokens;
        if (typeof usage.prompt_tokens === "number")
          inputTokens = usage.prompt_tokens;
        if (typeof usage.completion_tokens === "number")
          outputTokens = usage.completion_tokens;
      }
    }

    if (
      traceReq.url.includes("openai.com") ||
      traceReq.url.includes("api.openai")
    ) {
      provider = "openai";
    } else if (
      traceReq.url.includes("anthropic.com") ||
      traceReq.url.includes("api.anthropic")
    ) {
      provider = "anthropic";
    }

    return {
      seq,
      url: traceReq.url,
      method: traceReq.method,
      purpose,
      requestAt,
      responseAt: error ? null : responseAt,
      status: error ? 0 : (traceRes?.status ?? 0),
      provider,
      model,
      inputTokens,
      outputTokens,
      totalDurationMs,
    };
  }

  private sanitizeStackTrace(stack?: string): string | undefined {
    if (!stack) return undefined;
    const userHome = homedir();
    return sanitizePath(stack, userHome)
      .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "[IP]")
      .replace(/:\d{4,5}(?=[\/\\\s]|$)/g, ":[PORT]");
  }

  private createTraceRecord(
    seq: number,
    purpose: string,
    requestAt: string,
    traceReq: TraceRequest,
    traceRes: TraceResponse | null,
    error: { message: string; stack?: string } | null,
    latency?: {
      requestSentAt?: number;
      firstTokenAt?: number;
      lastTokenAt?: number;
    },
  ): TraceRecord {
    return {
      id: seq,
      purpose,
      requestAt,
      responseAt: new Date().toISOString(),
      request: traceReq,
      response: traceRes,
      error,
      requestSentAt: latency?.requestSentAt,
      firstTokenAt: latency?.firstTokenAt ?? undefined,
      lastTokenAt: latency?.lastTokenAt ?? undefined,
    };
  }

  private writeParsedCacheAsync(
    session: string,
    seq: number,
    record: TraceRecord,
    traceDir?: string,
  ): void {
    try {
      const parsed = parse.detectAndParse(
        record as Parameters<typeof parse.detectAndParse>[0],
      );
      this.writeQueue.writeParsedCache(
        session,
        seq,
        {
          ...(parsed as unknown as Record<string, unknown>),
          _pcv: parse.PARSED_CACHE_VERSION,
        },
        traceDir,
      );
    } catch {
      // fail silently — parsed cache is optional
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.pending);
    await this.writeQueue.flush();
    await Promise.all(this.reconcilers.map((r) => r.reconcile()));
  }

  async stop(): Promise<void> {
    this.runningTools.clear();
    await Promise.allSettled(this.pending);
    await this.writeQueue.close();
    if (this.reconcilerStarted) {
      await Promise.all(this.reconcilers.map((r) => r.stop()));
      this.reconcilerStarted = false;
    }
    this.uninstallInterceptor();
  }

  wrap(fetch: typeof globalThis.fetch): typeof fetch {
    const capturedOrig = fetch;
    return async (input, init) => this.tracedFetch(input, init, capturedOrig);
  }

  getInterceptor(): typeof fetch {
    const capturedOrig = this.origFetch;
    return async (input, init) => this.tracedFetch(input, init, capturedOrig);
  }

  installInterceptor(): void {
    if (this.interceptorInstalled) return;
    this.origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) =>
      this.tracedFetch(input, init, this.origFetch);
    this.interceptorInstalled = true;
  }

  uninstallInterceptor(): void {
    if (!this.interceptorInstalled) return;
    globalThis.fetch = this.origFetch;
    this.interceptorInstalled = false;
  }
}
