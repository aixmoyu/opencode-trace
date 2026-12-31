import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GLOBAL_TRACE_DIR,
  LOCAL_TRACE_DIR,
  parseRange,
  inRange,
  parseFlags,
  parseStrictFlags,
  parseDuration,
  findSessionTraceDir,
} from "./utils.js";
import { store } from "@opencode-trace/core";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit_${code}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseRange", () => {
  it("includes the final request for a single-number range", () => {
    expect(parseRange("3", 10)).toEqual({ start: 3, end: 11 });
  });

  it("parses 'N:M' range with explicit end", () => {
    expect(parseRange("1:3", 10)).toEqual({ start: 1, end: 3 });
  });

  it("parses 'N:' range with null end (open-ended)", () => {
    expect(parseRange("2:", 10)).toEqual({ start: 2, end: null });
  });

  it.each([
    ["0", "Request ID must be >= 1"],
    ["0:5", "Range start must be >= 1"],
    ["3:3", "Range end must be > start"],
    ["3:2", "Range end must be > start"],
    ["abc", "Invalid range format"],
    ["1:2:3", "Invalid range format"],
  ])("rejects invalid range %s", (input, reason) => {
    expect(() => parseRange(input, 10)).toThrow("exit_1");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(reason));
  });
});

describe("inRange", () => {
  it("returns true when range is null (no filter)", () => {
    expect(inRange(5, null)).toBe(true);
  });

  it("returns false when reqId < start", () => {
    expect(inRange(2, { start: 3, end: 5 })).toBe(false);
  });

  it("returns false when reqId equals end (half-open interval)", () => {
    expect(inRange(5, { start: 3, end: 5 })).toBe(false);
  });

  it("returns false when reqId is past end", () => {
    expect(inRange(10, { start: 3, end: 5 })).toBe(false);
  });

  it("returns true when reqId is at start boundary", () => {
    expect(inRange(3, { start: 3, end: 5 })).toBe(true);
  });

  it("returns true when reqId is strictly inside [start, end)", () => {
    expect(inRange(4, { start: 3, end: 5 })).toBe(true);
  });

  it("returns true when reqId >= start and end is null", () => {
    expect(inRange(4, { start: 3, end: null })).toBe(true);
    expect(inRange(100, { start: 3, end: null })).toBe(true);
  });
});

describe("parseFlags", () => {
  it("returns empty result for no args", () => {
    expect(parseFlags([])).toEqual({ positional: [], flags: {} });
  });

  it("recognises -g shorthand", () => {
    const { flags } = parseFlags(["-g"]);
    expect(flags.global).toBe(true);
  });

  it("recognises --global longhand", () => {
    const { flags } = parseFlags(["--global"]);
    expect(flags.global).toBe(true);
  });

  it("recognises -l flag", () => {
    const { flags } = parseFlags(["-l"]);
    expect(flags.local).toBe(true);
  });

  it("recognises -s flag", () => {
    const { flags } = parseFlags(["-s"]);
    expect(flags.session).toBe(true);
  });

  it("accepts -d global", () => {
    const { flags } = parseFlags(["-d", "global"]);
    expect(flags.dir).toBe("global");
  });

  it("accepts -d local", () => {
    const { flags } = parseFlags(["-d", "local"]);
    expect(flags.dir).toBe("local");
  });

  it("accepts --dir longhand", () => {
    const { flags } = parseFlags(["--dir", "global"]);
    expect(flags.dir).toBe("global");
  });

  it("throws exit_1 for -d invalid", () => {
    expect(() => parseFlags(["-d", "weird"])).toThrow("exit_1");
  });

  it("accepts -r N", () => {
    const { flags } = parseFlags(["-r", "3"]);
    expect(flags.req).toBe("3");
  });

  it("keeps an output path containing spaces intact", () => {
    const output = join(tmpdir(), "some folder", "export.json");
    expect(parseFlags(["-o", output]).flags.output).toBe(output);
  });

  it.each(["metadata", "conversation", "changes", "raw", "otlp"])("accepts -t %s", (type) => {
    expect(parseFlags(["-t", type]).flags.type).toBe(type);
  });

  it("throws exit_1 for -t invalid", () => {
    expect(() => parseFlags(["-t", "garbage"])).toThrow("exit_1");
  });

  it("accepts --format json", () => {
    const { flags } = parseFlags(["--format", "json"]);
    expect(flags.format).toBe("json");
  });

  it("accepts --format xml", () => {
    const { flags } = parseFlags(["--format", "xml"]);
    expect(flags.format).toBe("xml");
  });

  it("throws exit_1 for --format invalid", () => {
    expect(() => parseFlags(["--format", "yaml"])).toThrow("exit_1");
  });

  it("accepts --compact", () => {
    const { flags } = parseFlags(["--compact"]);
    expect(flags.compact).toBe(true);
  });

  it("accepts --collapse with comma list (raw value stored)", () => {
    const { flags } = parseFlags(["--collapse", "sys,tool"]);
    expect(flags.collapse).toBe("sys,tool");
  });

  it("accepts --collapse-blocks with comma list (raw value stored)", () => {
    const { flags } = parseFlags(["--collapse-blocks", "text,thinking"]);
    expect(flags.collapseBlocks).toBe("text,thinking");
  });

  it("accepts --repair", () => {
    const { flags } = parseFlags(["--repair"]);
    expect(flags.repair).toBe(true);
  });

  it("collects positional args and ignores unknown -flags", () => {
    const { positional, flags } = parseFlags([
      "session-1",
      "session-2",
      "--unknown",
    ]);
    expect(positional).toEqual(["session-1", "session-2"]);
    expect(flags).toEqual({});
  });

  it("parses combined flags and positional together", () => {
    const { positional, flags } = parseFlags([
      "cmd",
      "-g",
      "-d",
      "local",
      "session-1",
      "-r",
      "1:3",
    ]);
    expect(positional).toEqual(["cmd", "session-1"]);
    expect(flags).toMatchObject({
      global: true,
      dir: "local",
      req: "1:3",
    });
  });
});

describe("parseStrictFlags", () => {
  const spec = {
    value: ["keep-last"],
    boolean: ["yes", "dry-run"],
    aliases: { y: "yes" },
    positional: false,
    usage: "Usage: demo",
  };

  it("accepts the documented spellings", () => {
    expect(parseStrictFlags(["--yes", "--dry-run", "--keep-last", "5"], spec)).toEqual({
      flags: { yes: true, "dry-run": true, "keep-last": "5" },
      positional: [],
    });
    expect(parseStrictFlags(["-y", "--keep-last=5"], spec).flags).toEqual({
      yes: true,
      "keep-last": "5",
    });
  });

  it("refuses a boolean option written with a value, whatever the value says", () => {
    // The review found `--yes=false` deleting data and `--dry-run=true` moving
    // records: a bare option with `=` is a syntax mistake, never consent.
    for (const arg of ["--yes=false", "--yes=true", "--dry-run=true", "--dry-run=", "--yes="]) {
      expect(() => parseStrictFlags([arg], spec)).toThrow(
        `Option --${arg.slice(2, arg.indexOf("="))} does not take a value`,
      );
    }
  });

  it("refuses unknown options, with or without a value", () => {
    for (const arg of ["--prune-everything", "--keep-days=30", "--verbose=1", "-x"]) {
      expect(() => parseStrictFlags([arg], spec)).toThrow("Unknown option");
    }
  });

  it("refuses a missing value and bare words when positional is off", () => {
    expect(() => parseStrictFlags(["--keep-last"], spec)).toThrow("Missing value for --keep-last.");
    expect(() => parseStrictFlags(["--keep-last", "--yes"], spec)).toThrow(
      "Missing value for --keep-last.",
    );
    expect(() => parseStrictFlags(["5"], spec)).toThrow("Unexpected argument: 5.");
  });

  it("collects bare words when positional is on and still refuses unknown options", () => {
    const open = { ...spec, value: ["to"], positional: true };
    expect(parseStrictFlags(["ses_a", "ses_b", "--to", "local"], open)).toEqual({
      flags: { to: "local" },
      positional: ["ses_a", "ses_b"],
    });
    expect(() => parseStrictFlags(["ses_a", "--dry-run=true"], open)).toThrow(
      "does not take a value",
    );
  });
});

describe("findSessionTraceDir", () => {
  beforeEach(() => {
    vi.spyOn(store, "sessionStorage").mockReturnValue(null);
  });

  it("refuses split storage even when a session has metadata", () => {
    vi.mocked(store.sessionStorage).mockReturnValue("split");
    const read = vi.spyOn(store, "readSessionMetadata").mockReturnValue({ title: "partial" } as never);
    expect(() => findSessionTraceDir("split")).toThrow(/both global and project/);
    expect(read).not.toHaveBeenCalled();
  });

  it("uses recorded data before a stale local metadata-only copy", () => {
    vi.mocked(store.sessionStorage).mockReturnValue("global");
    const read = vi.spyOn(store, "readSessionMetadata").mockReturnValue({ title: "local" } as never);
    expect(findSessionTraceDir("recorded")).toBe(GLOBAL_TRACE_DIR);
    expect(read).not.toHaveBeenCalled();
  });

  it("returns LOCAL_TRACE_DIR when session metadata is in local dir", () => {
    vi.spyOn(store, "readSessionMetadata").mockImplementation(
      (_id: string, dir: string) => {
        if (dir === LOCAL_TRACE_DIR) {
          return { sessionId: "abc" } as any;
        }
        return null;
      },
    );
    expect(findSessionTraceDir("abc")).toBe(LOCAL_TRACE_DIR);
  });

  it("returns GLOBAL_TRACE_DIR when session metadata is in global dir", () => {
    vi.spyOn(store, "readSessionMetadata").mockImplementation(
      (_id: string, dir: string) => {
        if (dir === GLOBAL_TRACE_DIR) {
          return { sessionId: "abc" } as any;
        }
        return null;
      },
    );
    expect(findSessionTraceDir("abc")).toBe(GLOBAL_TRACE_DIR);
  });

  it("falls back to local records when metadata is absent", () => {
    vi.spyOn(store, "readSessionMetadata").mockReturnValue(null);
    vi.spyOn(store, "getSessionRecords").mockImplementation(
      (_id: string, opts?: { traceDir?: string }) => {
        if (opts?.traceDir === LOCAL_TRACE_DIR) {
          return [{} as any];
        }
        return [];
      },
    );
    expect(findSessionTraceDir("abc")).toBe(LOCAL_TRACE_DIR);
  });

  it("falls back to global records when metadata is absent", () => {
    vi.spyOn(store, "readSessionMetadata").mockReturnValue(null);
    vi.spyOn(store, "getSessionRecords").mockImplementation(
      (_id: string, opts?: { traceDir?: string }) => {
        if (opts?.traceDir === GLOBAL_TRACE_DIR) {
          return [{} as any];
        }
        return [];
      },
    );
    expect(findSessionTraceDir("abc")).toBe(GLOBAL_TRACE_DIR);
  });

  it("prefers local metadata over global metadata", () => {
    vi.spyOn(store, "readSessionMetadata").mockReturnValue({
      sessionId: "abc",
    } as any);
    expect(findSessionTraceDir("abc")).toBe(LOCAL_TRACE_DIR);
  });

  it("returns null when session exists in neither dir", () => {
    vi.spyOn(store, "readSessionMetadata").mockReturnValue(null);
    vi.spyOn(store, "getSessionRecords").mockReturnValue([]);
    expect(findSessionTraceDir("nonexistent")).toBeNull();
  });
});

describe("parseDuration", () => {
  it("converts every supported unit to milliseconds", () => {
    expect(parseDuration("30d")).toBe(30 * 86_400_000);
    expect(parseDuration("12h")).toBe(12 * 3_600_000);
    expect(parseDuration("2w")).toBe(2 * 604_800_000);
    expect(parseDuration("90m")).toBe(90 * 60_000);
    expect(parseDuration("45s")).toBe(45_000);
  });

  it("accepts surrounding whitespace", () => {
    expect(parseDuration(" 7d ")).toBe(7 * 86_400_000);
  });

  it("rejects malformed, zero, negative and oversized values", () => {
    for (const bad of ["d", "30", "30x", "-1d", "0d", "1.5d", "1e3d", "99999999999999999999d"]) {
      expect(() => parseDuration(bad)).toThrow(/Invalid duration/);
    }
  });
});

describe("parseFlags retention options", () => {
  it("recognises --older-than, --keep-last, --dry-run, --yes and --to", () => {
    const { flags, positional } = parseFlags([
      "--older-than", "30d",
      "--keep-last", "5",
      "--dry-run",
      "-y",
      "--to", "local",
      "session-id",
    ]);
    expect(flags).toMatchObject({
      "older-than": "30d",
      "keep-last": "5",
      "dry-run": true,
      yes: true,
      to: "local",
    });
    expect(positional).toEqual(["session-id"]);
  });
});
