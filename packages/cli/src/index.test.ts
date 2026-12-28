import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const CLI_PATH = resolve(__dirname, "..", "dist", "index.js");

function runCLI(
  args: string,
  cwd?: string,
): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args.split(" ")], {
      encoding: "utf-8",
      cwd: cwd ?? resolve(__dirname, ".."),
      env: { ...process.env, OPENCODE_TRACE_DIR: join(testDir, "global") },
    });
    return { stdout, stderr: "", exitCode: 0 };
  } catch (error: any) {
    if (!error.status) throw error;
    return {
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
      exitCode: error.status ?? 1,
    };
  }
}

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "cli-test-"));
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

describe("parseCollapse", () => {
  it("should accept valid collapse options in flags", () => {
    const result = runCLI("help --collapse sys,tool,msgs");
    expect(result.exitCode).toBe(0);
  });
});

describe("parseCollapseBlocks", () => {
  it("should accept valid block types in flags", () => {
    const result = runCLI("help --collapse-blocks text,thinking");
    expect(result.exitCode).toBe(0);
  });
});

describe("export validation", () => {
  it("help shows output folder requirement for conversation export", () => {
    const result = runCLI("help");
    expect(result.stdout).toContain("-o: output folder path");
  });
});

describe("help text", () => {
  it("should show --collapse option in help", () => {
    const result = runCLI("help");
    expect(result.stdout).toContain("--collapse");
    expect(result.stdout).toContain("sys,tool,msgs");
  });

  it("should show --collapse-blocks option in help", () => {
    const result = runCLI("help");
    expect(result.stdout).toContain("--collapse-blocks");
    expect(result.stdout).toContain("text,thinking,td,tc,tr,image,other");
  });
});

describe("--local flag", () => {
  it("enable --local saves to local directory", () => {
    const result = runCLI(`enable --local`, testDir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("local");

    const localConfig = join(testDir, ".opencode-trace", "config.json");
    expect(existsSync(localConfig)).toBe(true);
  });

  it("enable without --local saves to global directory", () => {
    const result = runCLI(`enable`, testDir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("global");
    expect(existsSync(join(testDir, "global", "config.json"))).toBe(true);
    expect(existsSync(join(testDir, ".opencode-trace", "config.json"))).toBe(false);
  });

  it("repairs a damaged global config and selects local storage in one command", () => {
    mkdirSync(join(testDir, "global"));
    const config = join(testDir, "global", "config.json");
    writeFileSync(config, "{");
    expect(runCLI("enable -g -d local", testDir).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({
      global_trace_enabled: true, storage_preference: "local",
    });
  });

  it("disable --local affects local directory", () => {
    const result = runCLI(`disable --local`, testDir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("local");

    const localConfig = join(testDir, ".opencode-trace", "config.json");
    expect(existsSync(localConfig)).toBe(true);
  });

  it("status --local shows local status", () => {
    const result = runCLI(`status --local`, testDir);
    expect(result.exitCode).toBe(0);
  });
});
