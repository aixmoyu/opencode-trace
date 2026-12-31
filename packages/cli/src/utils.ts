import { resolve } from "node:path";
import { store, getTraceDir } from "@opencode-trace/core";

export const GLOBAL_TRACE_DIR = getTraceDir();
export const LOCAL_TRACE_DIR = resolve(process.cwd(), ".opencode-trace");

export interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export interface RequestRange {
  start: number;
  end: number | null;
}

export function parseRange(rangeStr: string, lastReqId: number): RequestRange {
  if (!/^\d+(:\d*)?$/.test(rangeStr)) {
    console.error(
      `Error: Invalid range format: ${rangeStr}. Expected format: "N" or "N:M"`,
    );
    process.exit(1);
  }

  if (rangeStr.includes(":")) {
    const parts = rangeStr.split(":");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : null;

    if (start < 1) {
      console.error(`Error: Range start must be >= 1, got: ${start}`);
      process.exit(1);
    }
    if (end !== null && end <= start) {
      console.error(`Error: Range end must be > start, got: ${start}:${end}`);
      process.exit(1);
    }

    return { start, end };
  }
  const start = parseInt(rangeStr, 10);
  if (start < 1) {
    console.error(`Error: Request ID must be >= 1, got: ${start}`);
    process.exit(1);
  }
  // A bare N includes the last request. Explicit N:M remains half-open.
  return { start, end: lastReqId + 1 };
}

export function inRange(reqId: number, range: RequestRange | null): boolean {
  if (!range) return true;
  if (reqId < range.start) return false;
  if (range.end !== null && reqId >= range.end) return false;
  return true;
}

const DURATION_UNITS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

// "30d", "12h", "2w", "90m" → milliseconds. Throws on anything else so callers
// can turn it into a usage error instead of a silent zero.
export function parseDuration(input: string): number {
  const match = /^(\d+)\s*([smhdw])$/.exec(input.trim());
  if (!match) {
    throw new Error(
      `Invalid duration: ${input}. Expected <number><unit>, e.g. 30d, 12h, 2w`,
    );
  }
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`Invalid duration: ${input}. The amount must be a positive integer.`);
  }
  const ms = amount * DURATION_UNITS[match[2]];
  if (!Number.isSafeInteger(ms)) {
    throw new Error(`Invalid duration: ${input}. The value is too large.`);
  }
  return ms;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseFlags(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "-s" || arg === "--session") {
      flags.session = true;
    } else if (arg === "-g" || arg === "--global") {
      flags.global = true;
    } else if (arg === "-l" || arg === "--local") {
      flags.local = true;
    } else if (arg === "-d" || arg === "--dir") {
      if (i + 1 < argv.length) {
        const val = argv[++i];
        if (val !== "global" && val !== "local") {
          console.error(`Error: Invalid dir value: ${val}. Valid: global, local`);
          process.exit(1);
        }
        flags.dir = val;
      } else {
        console.error("Error: Missing dir value. Valid: global, local");
        process.exit(1);
      }
    } else if (arg === "-r" && i + 1 < argv.length) {
      flags.req = argv[++i];
    } else if (arg === "-o" && i + 1 < argv.length) {
      flags.output = argv[++i];
    } else if (arg === "-t" && i + 1 < argv.length) {
      const t = argv[++i];
      if (!["metadata", "conversation", "changes", "raw", "otlp"].includes(t)) {
        console.error(
          `Error: Invalid export type: ${t}. Valid: metadata, conversation, changes, raw, otlp`,
        );
        process.exit(1);
      }
      flags.type = t;
    } else if (arg === "--format" && i + 1 < argv.length) {
      const fmt = argv[++i];
      if (fmt !== "json" && fmt !== "xml") {
        console.error(`Error: Invalid format: ${fmt}. Valid: json, xml`);
        process.exit(1);
      }
      flags.format = fmt;
    } else if (arg === "--compact") {
      flags.compact = true;
    } else if (arg === "--collapse" && i + 1 < argv.length) {
      flags.collapse = argv[++i];
    } else if (arg === "--collapse-blocks" && i + 1 < argv.length) {
      flags.collapseBlocks = argv[++i];
    } else if (arg === "--repair") {
      flags.repair = true;
    } else if (arg === "--older-than" && i + 1 < argv.length) {
      flags["older-than"] = argv[++i];
    } else if (arg === "--keep-last" && i + 1 < argv.length) {
      flags["keep-last"] = argv[++i];
    } else if (arg === "--dry-run") {
      flags["dry-run"] = true;
    } else if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
    } else if (arg === "--to" && i + 1 < argv.length) {
      const val = argv[++i];
      if (val !== "global" && val !== "local") {
        console.error(`Error: Invalid --to value: ${val}. Valid: global, local`);
        process.exit(1);
      }
      flags.to = val;
    } else if (arg === "--on-conflict" && i + 1 < argv.length) {
      flags["on-conflict"] = argv[++i];
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
    i++;
  }

  return { positional, flags };
}

export interface StrictFlags {
  /** Every option that takes a value, e.g. `to`, `on-conflict`, `keep-last`. */
  value: readonly string[];
  /** Allowed values for an option; any other value is refused before the command runs. */
  choices?: Record<string, readonly string[]>;
  /** Every option that stands alone, e.g. `yes`, `dry-run`. Also matched by `-y`. */
  boolean: readonly string[];
  /** Short spellings that stand for a boolean option, e.g. `{ y: "yes" }`. */
  aliases?: Record<string, string>;
  /** Whether bare words are accepted. Defaults to true. */
  positional?: boolean;
  usage: string;
}

/**
 * Argument parser for commands that delete or move records.
 *
 * `parseFlags` is lenient by design: an option it does not know is dropped
 * silently, and `--flag=value` never matches a bare flag. For a destructive
 * command that is dangerous — `--dry-run=true` is ignored and the run goes
 * ahead for real, and `--yes=false` reads as consent. This parser refuses
 * anything it does not understand before the command does any work:
 *
 *  * a boolean option written with a value (`--yes=false`, `--dry-run=`) is an
 *    error, whatever the value says;
 *  * an unknown option, with or without `=`, is an error;
 *  * a value option may be written `--keep-last 5` or `--keep-last=5`, and a
 *    missing value is an error;
 *  * a bare word is an error unless `positional` is enabled.
 */
export function parseStrictFlags(argv: readonly string[], spec: StrictFlags) {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const { value, choices = {}, boolean, aliases = {}, usage } = spec;
  const fail = (message: string): never => {
    throw new Error(`${message} ${usage}`);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") ? arg.slice(2, eq === -1 ? undefined : eq) : arg.slice(1);
    if (arg === "-" || !arg.startsWith("-")) {
      if (spec.positional === false) fail(`Unexpected argument: ${arg}.`);
      positional.push(arg);
      continue;
    }
    if (!arg.startsWith("--") && !aliases[arg.slice(1)]) {
      fail(`Unknown option: ${arg}.`);
    }
    if (!arg.startsWith("--")) {
      // Short boolean alias such as `-y`; it can never carry a value.
      flags[aliases[arg.slice(1)]] = true;
      continue;
    }
    if (value.includes(name)) {
      const next = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
      if (next === undefined || (eq === -1 && next.startsWith("-"))) {
        fail(`Missing value for --${name}.`);
      }
      i += eq === -1 ? 1 : 0;
      const allowed = choices[name];
      if (allowed && !allowed.includes(next)) {
        fail(`Invalid --${name} value: ${next}. Valid: ${allowed.join(", ")}.`);
      }
      flags[name] = next;
      continue;
    }
    if (boolean.includes(name)) {
      // The value is irrelevant: a bare option written with `=` is a mistake
      // about the command's syntax and must stop the run.
      if (eq !== -1) fail(`Option --${name} does not take a value (write --${name}).`);
      flags[name] = true;
      continue;
    }
    fail(`Unknown option: ${arg}.`);
  }
  return { flags, positional };
}

/**
 * `parseStrictFlags` for a command's entry point: on a bad argument it prints
 * the reason and the usage line and exits with status 1, so a destructive
 * command never continues past a malformed option.
 */
export function strictFlags(argv: readonly string[], spec: StrictFlags) {
  try {
    return parseStrictFlags(argv, spec);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }
}

export function findSessionTraceDir(sessionId: string): string | null {
  const location = store.sessionStorage(sessionId, GLOBAL_TRACE_DIR, LOCAL_TRACE_DIR);
  if (location === "split") {
    throw new Error("Session has records in both global and project storage. Back up both directories before exporting.");
  }
  if (location) return location === "local" ? LOCAL_TRACE_DIR : GLOBAL_TRACE_DIR;
  const localMeta = store.readSessionMetadata(sessionId, LOCAL_TRACE_DIR);
  if (localMeta) return LOCAL_TRACE_DIR;

  const globalMeta = store.readSessionMetadata(sessionId, GLOBAL_TRACE_DIR);
  if (globalMeta) return GLOBAL_TRACE_DIR;

  const localRecords = store.getSessionRecords(sessionId, {
    traceDir: LOCAL_TRACE_DIR,
  });
  if (localRecords.length > 0) return LOCAL_TRACE_DIR;

  const globalRecords = store.getSessionRecords(sessionId, {
    traceDir: GLOBAL_TRACE_DIR,
  });
  if (globalRecords.length > 0) return GLOBAL_TRACE_DIR;

  return null;
}
