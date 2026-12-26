import type { Plugin } from "@opencode/plugin";
import { join } from "node:path";
import { logger } from "@opencode-trace/core";
import { formatStatus, runTraceCommand } from "./commands.js";
import { release } from "./reservation.js";
import { TracePlugin } from "./plugin-instance.js";

// V2 exposes the provider exchange directly. Never patch the server's fetch.
export async function setup(ctx: Plugin.Context) {
  const instance = new TracePlugin({
    localDir: join(ctx.location.directory, ".opencode-trace"),
  });
  await instance.initStateManager();
  const state = instance.getStateManager()!;
  type Meta = Awaited<ReturnType<TracePlugin["captureRequestMeta"]>>;
  // A transport failure before headers has no http.response callback.
  // Keep only the reservation and abort signal here, never the request body.
  type Waiting = {
    session: string;
    kind: string;
    started: number;
    deferred?: boolean;
    detach: () => void;
    cancel: () => void;
  };
  const requests = new WeakMap<Request, { meta: Meta; waiting?: Waiting }>();
  const awaitingResponse = new Set<Waiting>();

  function track(meta: NonNullable<Meta>, kind: string, signal: AbortSignal) {
    const { session, traceDir, seq, requestAt } = meta;
    const waiting: Waiting = {
      session,
      kind,
      started: Date.parse(requestAt),
      detach() {
        awaitingResponse.delete(waiting);
        signal.removeEventListener("abort", waiting.cancel);
      },
      cancel() {
        if (!awaitingResponse.has(waiting)) return;
        waiting.detach();
        release(join(traceDir, session), seq);
      },
    };
    awaitingResponse.add(waiting);
    signal.addEventListener("abort", waiting.cancel, { once: true });
    if (signal.aborted) waiting.cancel();
    return waiting;
  }

  // A successful response on another request (even a retry) is not an end
  // signal. Only retire pre-header model work at the host execution boundary.
  // Title and independent generate requests can outlive that boundary.
  function finishModelWork(session: string, ended: number, terminal = false) {
    for (const waiting of awaitingResponse) {
      if (waiting.session !== session || waiting.started > ended) continue;
      if (waiting.kind === "primary" || waiting.kind === "compaction") {
        waiting.cancel();
      } else if (
        terminal &&
        (waiting.kind === "title" || waiting.kind === "generate")
      ) {
        // No transport-error hook for auxiliary requests. A terminal execution
        // frees the disk reservation but leaves the exact Request in the WeakMap.
        waiting.deferred = true;
        waiting.cancel();
      }
    }
  }

  const controller = new AbortController();
  async function watchSessions() {
    if (!ctx.event?.subscribe) return;
    for await (const event of ctx.event.subscribe({
      types: [
        "session.renamed",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.execution.succeeded",
      ],
      signal: controller.signal,
    })) {
      if (event.type !== "session.renamed") {
        finishModelWork(event.data.sessionID, event.created, true);
        continue;
      }
      const { sessionID, title } = event.data;
      try {
        if (!instance.shouldRecord(sessionID)) continue;
        const location = instance.recordedLocation(sessionID);
        if (location === "global" || location === "local") {
          const target =
            location === "local" ? instance.getLocalConfigManager() : state;
          target?.updateSessionMetadata(sessionID, { title });
        }
      } catch (error) {
        logger.warn("Trace title update failed", { error: String(error) });
      }
    }
  }
  void watchSessions().catch((error) => {
    if (!controller.signal.aborted)
      logger.warn("Trace session subscription failed", {
        error: String(error),
      });
  });

  try {
    await ctx.session.hook("experimental.idle", ({ sessionID }) => {
      finishModelWork(sessionID, Date.now());
    });
  } catch (error) {
    // Older hosts may only support the execution events above.
    logger.warn("Trace idle hook unavailable", { error: String(error) });
  }

  // Synthetic descriptions are UI-only. Strip the tagged message from all
  // model contexts as well, including title and compaction requests.
  for (const hook of ["context", "title", "compaction", "generate"] as const) {
    await ctx.session.hook(hook, (event) => {
      event.messages = event.messages.filter(
        (message) => message.metadata?.opencodeTraceFeedback !== true,
      );
    });
  }

  await ctx.session.hook(
    "http.request",
    async ({ request, sessionID, kind }) => {
      try {
        const meta = await instance.captureRequestMeta(
          request,
          sessionID,
          kind,
        );
        requests.set(request, {
          meta,
          waiting: meta ? track(meta, kind, request.signal) : undefined,
        });
      } catch (error) {
        logger.warn("Trace request capture failed", { error: String(error) });
      }
    },
  );
  await ctx.session.hook("http.response", async (event) => {
    const { request, sessionID, kind } = event;
    try {
      const entry = requests.get(request);
      const deferred = entry?.waiting?.deferred;
      if (entry?.waiting && !deferred && !awaitingResponse.has(entry.waiting))
        return;
      // Take ownership synchronously, before stream setup or cancellation.
      // From here the write queue owns the marker until the record is durable.
      entry?.waiting?.detach();
      requests.set(request, { meta: null });
      const meta = entry
        ? entry.meta
        : await instance.captureRequestMeta(request, sessionID, kind);
      if (!meta) return;
      if (
        deferred &&
        (controller.signal.aborted ||
          request.signal.aborted ||
          !meta.generation ||
          !(await instance.resumeAuxiliary(meta, meta.generation)))
      )
        return;
      try {
        event.response = await instance.captureResponse(meta, event.response);
      } catch (error) {
        release(join(meta.traceDir, meta.session), meta.seq);
        throw error;
      }
      const info = await ctx.session.get({ sessionID });
      const target = instance.managerForDir(meta.traceDir)!;
      target.updateSessionMetadata(sessionID, {
        title: info.title,
        parentID: info.parentID,
        folderPath: info.location.directory,
        startedAt: new Date(info.time.created).toISOString(),
      });
      if (info.parentID) {
        const parent = instance.managerForDir(
          instance.resolveTraceDir(info.parentID),
        );
        parent?.addSubSession(info.parentID, sessionID);
      }
    } catch (error) {
      logger.warn("Trace response capture failed", { error: String(error) });
    }
  });

  // Standalone Mini and the full TUI both invoke commands via the server.
  // Only show a blocking form when the user explicitly requests it.
  const miniSessions = new Set<string>();
  await ctx.command.transform((editor) => {
    editor.add({
      name: "trace",
      description:
        "Control trace recording (on, off, status, help). Mini users: /trace mini",
      async execute({ sessionID, prompt }) {
        const mode = /^mini(?:\s+(on|off))?$/i.exec(prompt.text.trim());
        const disable = mode?.[1]?.toLowerCase() === "off";
        if (mode) {
          if (disable) miniSessions.delete(sessionID);
          else miniSessions.add(sessionID);
        }
        const text = mode
          ? (disable
              ? "Mini feedback disabled."
              : "Mini feedback enabled. Use /trace mini off to stop.") +
            "\n" +
            formatStatus(instance, sessionID)
          : runTraceCommand(instance, sessionID, prompt.text);
        if ((mode || miniSessions.has(sessionID)) && ctx.session.form?.create) {
          await ctx.session.form.create({
            sessionID,
            title: "OpenCode Trace",
            fields: [
              {
                type: "string",
                key: "dismiss",
                title: "Command result",
                description: text,
                options: [{ value: "done", label: "Done" }],
              },
            ],
          });
          return;
        }
        await ctx.session.synthetic({
          sessionID,
          text: "",
          description: text,
          metadata: { opencodeTraceFeedback: true },
          resume: false,
        });
      },
    });
  });

  if (ctx.tool.hook) {
    await ctx.tool.hook(
      "execute.before",
      ({ sessionID, id, tool, messageID, codemode }) => {
        return instance.beginTool(sessionID, id, tool, messageID, codemode);
      },
    );
    await ctx.tool.hook(
      "execute.after",
      ({ sessionID, messageID, id, status }) =>
        instance.endTool(
          sessionID,
          id,
          status === "error",
          Date.now(),
          messageID,
        ),
    );
  }

  await ctx.tool.transform((editor) => {
    for (const action of ["on", "off", "status"] as const) {
      editor.add({
        name: "trace_" + action,
        description:
          action === "status"
            ? "Show trace status"
            : "Turn tracing " + action + " for this session",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_, { sessionID }) {
          if (action !== "status")
            state.setSessionEnabled(sessionID, action === "on");
          return { content: formatStatus(instance, sessionID) };
        },
      });
    }
  });
  return async () => {
    controller.abort();
    await instance.stop();
    for (const waiting of awaitingResponse) waiting.cancel();
  };
}
