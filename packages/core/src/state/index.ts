import { isSessionId, readSessionMetadata } from "../store/location.js";
import { parseTimelineIndex } from "../store/timeline.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { promises as fs } from "node:fs";
import type { TraceRecord } from "../types.js";
import { logger } from "../logger.js";
import { safeRename, safeRenameSync } from "../platform.js";

export interface SessionState {
  id: string;
  status: "active" | "stopped" | "archived";
  startedAt: string | null;
  endedAt: string | null;
  requestCount: number;
  title?: string;
  parentID?: string;
  subSessions?: string[];
  trace_enabled?: boolean;
  storage_preference?: "global" | "local";
  folderPath?: string;
}

export interface SessionMetadata {
  title?: string;
  parentID?: string;
  subSessions?: string[];
  trace_enabled?: boolean;
  storage_preference?: "global" | "local";
  folderPath?: string;
  startedAt?: string;
}

export interface GlobalState {
  key: string;
  value: string | null;
  updatedAt: string;
}

const CONFIG_FILENAME = "config.json";
const CURRENT_SCHEMA_VERSION = 2;

interface ConfigFile {
  global_trace_enabled: boolean;
  storage_preference: "global" | "local";
  plugin_enabled: boolean;
  current_session: string | null;
  schema_version: number;
}

const DEFAULT_CONFIG: ConfigFile = {
  global_trace_enabled: true,
  storage_preference: "global",
  plugin_enabled: true,
  current_session: null,
  schema_version: CURRENT_SCHEMA_VERSION,
};

export class ConfigManager {
  private traceDir: string;
  private configPath: string;
  private configCache: ConfigFile | null = null;
  private configIssue?: string;

  get configError(): string | undefined {
    return this.configIssue;
  }

  constructor(traceDir: string) {
    this.traceDir = traceDir;
    this.configPath = join(traceDir, CONFIG_FILENAME);

    if (!existsSync(traceDir)) {
      mkdirSync(traceDir, { recursive: true });
    }
  }

  async init(): Promise<void> {
    mkdirSync(this.traceDir, { recursive: true });

    if (!existsSync(this.configPath)) {
      this.writeConfig({ ...DEFAULT_CONFIG });
    }

    this.configCache = this.readConfig();
  }

  private readConfig(): ConfigFile {
    try {
      const raw = readFileSync(this.configPath, "utf-8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
          ![true, false, "true", "false"].includes(parsed.global_trace_enabled as boolean | string)) {
        throw new Error("Invalid trace configuration");
      }
      this.configIssue = undefined;
      return {
        global_trace_enabled: normalizeBoolean(
          parsed.global_trace_enabled,
          DEFAULT_CONFIG.global_trace_enabled,
        ),
        storage_preference: normalizeStoragePreference(parsed.storage_preference),
        plugin_enabled: normalizeBoolean(
          parsed.plugin_enabled,
          DEFAULT_CONFIG.plugin_enabled,
        ),
        current_session:
          typeof parsed.current_session === "string"
            ? parsed.current_session
            : null,
        schema_version:
          typeof parsed.schema_version === "number"
            ? parsed.schema_version
            : CURRENT_SCHEMA_VERSION,
      };
    } catch (err) {
      if (!this.configIssue) {
        logger.error("Failed to read config.json, pausing this scope", {
          configPath: this.configPath,
          error: String(err),
        });
      }
      this.configIssue = "Invalid config.json or missing global_trace_enabled. This scope is paused.";
      return { ...DEFAULT_CONFIG, global_trace_enabled: false };
    }
  }

  private writeConfig(config: ConfigFile): void {
    try {
      const tmpPath = this.configPath + ".tmp";
      writeFileSync(tmpPath, JSON.stringify(config, null, 2), "utf-8");
      safeRenameSync(tmpPath, this.configPath);
      this.configIssue = undefined;
      this.configCache = config;
    } catch (err) {
      logger.error("Failed to write config.json", {
        configPath: this.configPath,
        error: String(err),
      });
      throw err;
    }
  }

  reloadConfig(): void {
    this.configCache = this.readConfig();
  }

  getGlobalState(key: string): string | null {
    if (!this.configCache) {
      this.configCache = this.readConfig();
    }
    const v = (this.configCache as unknown as Record<string, unknown>)[key];
    if (v === undefined || v === null) return null;
    if (typeof v === "boolean") return v ? "true" : "false";
    return String(v);
  }

  setGlobalState(key: string, value: string | null): void {
    if (key === "global_trace_enabled") {
      this.setTraceEnabled(value === "true");
      return;
    }
    const config = this.readConfig();
    if (this.configIssue) {
      throw new Error(this.configIssue);
    }
    if (key === "storage_preference") {
      config.storage_preference = normalizeStoragePreference(value);
    } else if (key === "plugin_enabled") {
      config.plugin_enabled = value !== "false";
    } else if (key === "current_session") {
      config.current_session = value;
    } else {
      (config as unknown as Record<string, unknown>)[key] = value;
    }
    this.writeConfig(config);
  }

  // An explicit on/off command may repair a paused scope. Apply its storage
  // preference in the same write so the recorder never sees the wrong root.
  setTraceEnabled(enabled: boolean, storage?: "global" | "local"): void {
    const config = this.readConfig();
    config.global_trace_enabled = enabled;
    if (storage) config.storage_preference = storage;
    this.writeConfig(config);
  }

  startSession(sessionId?: string): string {
    const id = sessionId ?? this.generateSessionId();
    mkdirSync(join(this.traceDir, id), { recursive: true });
    this.setGlobalState("current_session", id);
    this.updateSessionMetadata(id, { startedAt: new Date().toISOString() });
    return id;
  }

  stopSession(sessionId: string): void {
    const current = this.getGlobalState("current_session");
    if (current === sessionId) {
      this.setGlobalState("current_session", null);
    }
  }

  getSession(sessionId: string): SessionState | null {
    return this.getSessionFromFs(sessionId);
  }

  getActiveSession(): string | null {
    const sessionId = this.getGlobalState("current_session");
    if (!sessionId) return null;

    const sessionDir = join(this.traceDir, sessionId);
    if (!existsSync(sessionDir)) {
      this.setGlobalState("current_session", null);
      return null;
    }

    return sessionId;
  }

  async writeRecord(
    sessionId: string,
    seq: number,
    record: TraceRecord,
  ): Promise<void> {
    const sessionDir = join(this.traceDir, sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    const filePath = join(sessionDir, `${seq}.json`);
    const tmpPath = filePath + ".tmp";
    await fs.writeFile(tmpPath, JSON.stringify(record, null, 2));
    await safeRename(tmpPath, filePath);
  }

  listSessions(): SessionState[] {
    return this.listSessionsFromFs();
  }

  private generateSessionId(): string {
    return randomUUID();
  }

  private scanFsSessions(): string[] {
    try {
      const entries = readdirSync(this.traceDir, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory() && isSessionId(e.name))
        .map((e) => e.name);
    } catch (err) {
      logger.error("Failed to scan filesystem sessions", {
        traceDir: this.traceDir,
        error: String(err),
      });
      return [];
    }
  }

  private getSessionFromFs(sessionId: string): SessionState | null {
    const sessionDir = join(this.traceDir, sessionId);
    if (!existsSync(sessionDir)) return null;

    const metadata = this.readMetadataFile(sessionId);
    const isCurrentSession =
      this.configCache?.current_session === sessionId;

    // Fast path: read timeline.ndjson instead of all JSON files
    const ndjsonData = this.readNdjsonTiming(sessionDir);
    if (ndjsonData) {
      return {
        id: sessionId,
        status: isCurrentSession ? "active" : "stopped",
        startedAt: metadata.startedAt ?? ndjsonData.startedAt,
        endedAt: ndjsonData.endedAt,
        requestCount: ndjsonData.count,
        ...metadata,
      };
    }

    // Fall back: read all {seq}.json files
    const files = readdirSync(sessionDir).filter(
      (f) => /^\d+\.json$/.test(f),
    );

    if (files.length === 0) {
      return {
        id: sessionId,
        status: isCurrentSession ? "active" : "stopped",
        startedAt: metadata.startedAt ?? null,
        endedAt: null,
        requestCount: 0,
        ...metadata,
      };
    }

    let startedAt: string | null = null;
    let endedAt: string | null = null;
    let count = 0;

    for (const f of files) {
      try {
        const raw = readFileSync(join(sessionDir, f), "utf-8");
        const rec: TraceRecord = JSON.parse(raw);
        count++;
        if (!startedAt || rec.requestAt < startedAt) startedAt = rec.requestAt;
        if (!endedAt || rec.responseAt > endedAt) endedAt = rec.responseAt;
      } catch (err) {
        logger.error("Failed to read session record file", {
          sessionId,
          file: f,
          traceDir: this.traceDir,
          error: String(err),
        });
      }
    }

    return {
      id: sessionId,
      status: isCurrentSession ? "active" : "stopped",
      startedAt: metadata.startedAt ?? startedAt,
      endedAt,
      requestCount: count,
      ...metadata,
    };
  }

  private listSessionsFromFs(): SessionState[] {
    const ids = this.scanFsSessions();
    const sessions: SessionState[] = [];

    for (const id of ids) {
      const session = this.getSessionFromFs(id);
      if (session && (session.requestCount || readSessionMetadata(id, this.traceDir))) sessions.push(session);
    }

    return sessions.sort((a, b) =>
      (b.startedAt ?? "").localeCompare(a.startedAt ?? ""),
    );
  }

  /** Use the index only when it covers all source records. */
  private readNdjsonTiming(sessionDir: string): { startedAt: string | null; endedAt: string | null; count: number } | null {
    const indexPath = join(sessionDir, "timeline.ndjson");
    if (!existsSync(indexPath)) return null;
    try {
      const raw = readFileSync(indexPath, "utf-8");
      const entries = parseTimelineIndex(raw, readdirSync(sessionDir), sessionDir);
      if (!entries.length) return null;
      let startedAt: string | null = null;
      let endedAt: string | null = null;
      for (const entry of entries) {
        if (!startedAt || entry.requestAt < startedAt) startedAt = entry.requestAt;
        if (entry.responseAt && (!endedAt || entry.responseAt > endedAt)) endedAt = entry.responseAt;
      }
      return { startedAt, endedAt, count: entries.length };
    } catch {
      return null;
    }
  }

  private getMetadataPath(sessionId: string): string {
    return join(this.traceDir, sessionId, "metadata.json");
  }

  private readMetadataFile(sessionId: string): SessionMetadata {
    const metaPath = this.getMetadataPath(sessionId);
    if (!existsSync(metaPath)) {
      return {};
    }

    try {
      const raw = readFileSync(metaPath, "utf-8");
      return JSON.parse(raw) as SessionMetadata;
    } catch (err) {
      logger.error("Failed to read session metadata file", {
        sessionId,
        metaPath,
        traceDir: this.traceDir,
        error: String(err),
      });
      return {};
    }
  }

  private writeMetadataFile(
    sessionId: string,
    metadata: SessionMetadata,
  ): void {
    const sessionDir = join(this.traceDir, sessionId);
    if (!existsSync(sessionDir)) {
      mkdirSync(sessionDir, { recursive: true });
    }

    const metaPath = this.getMetadataPath(sessionId);
    if (metadata.storage_preference !== "global" && metadata.storage_preference !== "local") {
      delete metadata.storage_preference;
    }
    const tmpPath = metaPath + "." + randomUUID() + ".tmp";
    writeFileSync(tmpPath, JSON.stringify(metadata, null, 2), "utf-8");
    safeRenameSync(tmpPath, metaPath);
  }

  updateSessionMetadata(
    sessionId: string,
    metadata: Partial<SessionMetadata>,
  ): void {
    const existing = this.readMetadataFile(sessionId);
    const updated: SessionMetadata = { ...existing };

    if (metadata.title !== undefined) {
      updated.title = metadata.title;
    }
    if (metadata.parentID !== undefined) {
      updated.parentID = metadata.parentID;
    }
    if (metadata.folderPath !== undefined) {
      updated.folderPath = metadata.folderPath;
    }
    if (metadata.startedAt !== undefined) {
      updated.startedAt = metadata.startedAt;
    }
    if (metadata.trace_enabled !== undefined) {
      updated.trace_enabled = metadata.trace_enabled;
    }
    if (metadata.storage_preference !== undefined) {
      updated.storage_preference = metadata.storage_preference;
    }

    this.writeMetadataFile(sessionId, updated);
  }

  setSessionEnabled(sessionId: string, enabled: boolean | null): void {
    const existing = this.readMetadataFile(sessionId);
    const updated: SessionMetadata = { ...existing };
    if (enabled === null) {
      delete updated.trace_enabled;
    } else {
      updated.trace_enabled = enabled;
    }
    this.writeMetadataFile(sessionId, updated);
  }

  getSessionEnabled(sessionId: string): boolean | null {
    const metadata = this.readMetadataFile(sessionId);
    return typeof metadata.trace_enabled === "boolean" ? metadata.trace_enabled : null;
  }

  setSessionStoragePreference(sessionId: string, preference: "global" | "local"): void {
    const existing = this.readMetadataFile(sessionId);
    this.writeMetadataFile(sessionId, { ...existing, storage_preference: preference });
  }

  getSessionStoragePreference(sessionId: string): "global" | "local" | null {
    const metadata = this.readMetadataFile(sessionId);
    const pref = metadata.storage_preference;
    return pref === "local" || pref === "global" ? pref : null;
  }

  getStoragePreference(): "global" | "local" {
    if (!this.configCache) {
      this.configCache = this.readConfig();
    }
    return this.configCache.storage_preference;
  }

  setStoragePreference(preference: "global" | "local"): void {
    this.setGlobalState("storage_preference", preference);
  }

  isTraceEnabled(sessionId?: string): boolean {
    const globalEnabled =
      this.getGlobalState("global_trace_enabled") === "true";

    if (globalEnabled) return true;

    if (!sessionId) return false;

    return this.getSessionEnabled(sessionId) ?? false;
  }

  addSubSession(parentSessionId: string, subSessionId: string): void {
    const existing = this.readMetadataFile(parentSessionId);
    const subSessions = existing.subSessions ?? [];

    if (!subSessions.includes(subSessionId)) {
      subSessions.push(subSessionId);
      this.writeMetadataFile(parentSessionId, { ...existing, subSessions });
    }
  }
}

function normalizeBoolean(value: unknown, defaultValue: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return defaultValue;
}

function normalizeStoragePreference(value: unknown): "global" | "local" {
  if (value === "local") return "local";
  return "global";
}

const registry = new Map<string, ConfigManager>();
const registryInitPromises = new Map<string, Promise<void>>();

export function hasConfigManager(traceDir: string): boolean {
  return registry.has(traceDir);
}

export function getConfigManager(traceDir: string): ConfigManager {
  if (!registry.has(traceDir)) {
    const manager = new ConfigManager(traceDir);
    registry.set(traceDir, manager);
    registryInitPromises.set(traceDir, manager.init());
  }
  return registry.get(traceDir)!;
}

export async function initConfigManager(traceDir: string): Promise<ConfigManager> {
  const manager = getConfigManager(traceDir);
  await registryInitPromises.get(traceDir);
  return manager;
}

export type StateManager = ConfigManager;
