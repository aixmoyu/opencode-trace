// Root Vitest entry: aggregates the per-package configs so that running
// `npx vitest run` from the repository root executes every package's suite.
// Each package keeps its own vitest.config.ts (environment, globals, plugins);
// this file only lists them. CI still runs `npm run test` (turbo, per package),
// so a test file that is not picked up by its package config will show up here
// as a missing project rather than passing silently.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["packages/core", "packages/cli", "packages/plugin", "packages/viewer"],
  },
});
