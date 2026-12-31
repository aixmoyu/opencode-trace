import type {
  Plugin,
  PluginModule,
  Hooks,
  PluginInput,
  Config as PluginConfig,
} from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import type { Event, Session, Part } from "@opencode-ai/sdk";
import { join } from "node:path";
import { logger } from "@opencode-trace/core";
import { TracePlugin } from "./plugin-instance.js";

import { formatStatus, runTraceCommand } from "./commands.js";
import { setup } from "./v2.js";
export type { TraceRequest, TraceResponse, TraceRecord } from "@opencode-trace/core";

let testPlugin: TracePlugin | null = null;

export const TRACE_HANDLED = "__TRACE_HANDLED__";

export function _resetForTesting(): void {
  if (testPlugin) {
    testPlugin.uninstallInterceptor();
    testPlugin = null;
  }
}

/**
 * Test-only counterpart of `_resetForTesting()`: stops the current plugin and waits for its
 * pending writes before the test removes its trace directory.
 */
export async function _stopForTesting(): Promise<void> {
  if (testPlugin) {
    const plugin = testPlugin;
    testPlugin = null;
    await plugin.stop();
  }
}

export function _getTestPlugin(): TracePlugin | null {
  return testPlugin;
}

const plugin: Plugin = async (input: PluginInput) => {
  const localDir = join(input.directory, ".opencode-trace");
  const instance = new TracePlugin({ localDir });

  await instance.initStateManager();
  instance.installInterceptor();

  if (!instance.getStateManager()) {
    logger.error("StateManager initialization failed");
  }

  testPlugin = instance;

  const client = input.client;

  const hooks: Hooks = {
    event: async ({ event }: { event: Event }) => {
      if (!instance.getStateManager()) return;

      if (event.type === "message.part.updated") {
        const part = event.properties.part;
        // V1 can bypass tool.execute.after when execution throws.
        if (part.type === "tool" && part.state.status === "error") {
          await instance.endTool(part.sessionID, part.callID, true, part.state.time.end);
        }
        return;
      }

      if (
        event.type === "session.created" ||
        event.type === "session.updated"
      ) {
        const session = (event.properties as { info: Session }).info;

        if (!instance.shouldRecord(session.id)) return;

        const target = instance.managerForDir(instance.resolveTraceDir(session.id))!;
        const existing = target.getSession(session.id);
        if (!existing) {
          target.startSession(session.id);
        }

        target.updateSessionMetadata(session.id, {
          title: session.title,
          parentID: session.parentID,
          folderPath: session.directory,
        });

        if (session.parentID) {
          instance.managerForDir(instance.resolveTraceDir(session.parentID))?.addSubSession(session.parentID, session.id);
        }
      }
    },

    "tool.execute.after": async (
      input: { tool: string; sessionID: string; callID: string; args: unknown },
      output: { title: string; output: string; metadata: unknown },
    ) => {
      if (!instance.getStateManager()) return;

      await instance.endTool(input.sessionID, input.callID);
      if (input.tool === "task") {
        const metadata = output.metadata as Record<string, unknown> | undefined;
        if (metadata && typeof metadata.session_id === "string") {
          if (!instance.shouldRecord(input.sessionID)) return;
          const sm = instance.managerForDir(instance.resolveTraceDir(input.sessionID))!;
          sm.addSubSession(input.sessionID, metadata.session_id);
          instance.managerForDir(instance.resolveTraceDir(metadata.session_id))?.updateSessionMetadata(metadata.session_id, {
            parentID: input.sessionID,
          });
        }
      }
    },

    "chat.message": async (
      input: { sessionID: string; agent?: string; messageID?: string; variant?: string },
      _output: { message: import("@opencode-ai/sdk").UserMessage; parts: Part[] },
    ) => {
      if (!instance.getStateManager()) return;
      logger.info("chat.message", {
        sessionID: input.sessionID,
        messageID: input.messageID,
        agent: input.agent,
        variant: input.variant,
      });
    },

    "chat.params": async (
      input: { sessionID: string; agent: string; model: unknown; provider: unknown; message: unknown },
      _output: unknown,
    ) => {
      if (!instance.getStateManager()) return;
      logger.info("chat.params", {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
      });
    },

    "tool.execute.before": async (
      input: { tool: string; sessionID: string; callID: string },
      _output: { args: unknown },
    ) => {
      if (!instance.getStateManager()) return;
      await instance.beginTool(input.sessionID, input.callID, input.tool);
      logger.info("tool.execute.before", {
        sessionID: input.sessionID,
        callID: input.callID,
        tool: input.tool,
      });
    },

    config: async (input: PluginConfig) => {
      input.command = input.command ?? {};
      input.command["trace"] = {
        template: "",
        description: "Control trace recording: /trace <on|off|status> [-g] [-l] [-s] [-d global|local]",
      };
    },

    "command.execute.before": async (
      input: { command: string; sessionID: string; arguments: string },
      output: { parts: Part[] },
    ) => {
      if (input.command !== "trace") return;
      if (!instance.getStateManager()) return;

      const result = runTraceCommand(instance, input.sessionID, input.arguments);

      try {
        await client.session.prompt({
          path: { id: input.sessionID },
          body: {
            noReply: true,
            parts: [{ type: "text", text: result, ignored: true }],
          },
        });
      } catch (err) {
        logger.error("Failed to send trace command response", { error: String(err) });
      }

      output.parts.length = 0;
      throw new Error(TRACE_HANDLED);
    },

    tool: {
      trace_on: tool({
        description:
          "Enable trace recording for the current session.",
        args: {},
        execute: async (_, context) => {
          if (!instance.getStateManager()) {
            return "StateManager not initialized";
          }

          const sm = instance.getStateManager()!;
          sm.setSessionEnabled(context.sessionID, true);
          return `Trace enabled for session ${context.sessionID}\n${formatStatus(instance, context.sessionID)}`;
        },
      }),

      trace_off: tool({
        description:
          "Disable trace recording for the current session.",
        args: {},
        execute: async (_, context) => {
          if (!instance.getStateManager()) {
            return "StateManager not initialized";
          }

          const sm = instance.getStateManager()!;
          sm.setSessionEnabled(context.sessionID, false);
          return `Trace disabled for session ${context.sessionID}\n${formatStatus(instance, context.sessionID)}`;
        },
      }),

      trace_status: tool({
        description:
          "Show current trace recording status across all scopes (global, local, session) " +
          "and the effective recording state and storage location.",
        args: {},
        execute: async (_, context) => {
          if (!instance.getStateManager()) {
            return "StateManager not initialized";
          }
          return formatStatus(instance, context.sessionID);
        },
      }),
    },
  };

  return hooks;
};

const entrypoint: PluginModule & { setup: typeof setup } = {
  setup,
  id: "ljw1004.opencode-trace",
  server: plugin,
};

export default entrypoint;
