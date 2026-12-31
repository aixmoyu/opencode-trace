// Prettier gate for CI and `npm run lint`.
//
// The repository predates Prettier, so ~150 files are not yet formatted. Reformatting them in
// one commit would bury the lint rollout in noise, so the gate is a ratchet:
//   * files that were already unformatted on the base branch are reported but do not fail;
//   * a newly unformatted file fails the run.
// `npm run format` formats everything, after which the baseline shrinks to zero.
//
// The base is resolved in this order:
//   1. `FORMAT_BASE` (a ref or sha) when set;
//   2. `origin/main` when it can be resolved (a full local clone, or a CI checkout with history);
//   3. in GitHub Actions, the base commit of the pull request, fetched by sha. A `pull_request`
//      checkout is a depth-1 fetch of `refs/pull/N/merge`, so neither `origin/main` nor the
//      merge commit's first parent is present locally;
//   4. otherwise a strict check: every file must be formatted.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const BASE = process.env.FORMAT_BASE ?? "origin/main";
const EXT = /\.(ts|tsx|vue|mjs|cjs|js|json|md|ya?ml|css|scss|html)$/;

function run(cmd, args, input) {
  try {
    return {
      ok: true,
      stdout: execFileSync(cmd, args, {
        input,
        encoding: "utf8",
        maxBuffer: 64 << 20,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    };
  } catch (err) {
    return { ok: false, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
  }
}

function strictCheck(now) {
  console.error(`check-format: could not resolve a base branch; running a strict check instead.`);
  if (now.size) {
    console.error(`check-format: ${now.size} file(s) are not formatted. Run \`npm run format\`.`);
    for (const f of now) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log("check-format: all files formatted.");
  process.exit(0);
}

const now = new Set(
  run("npx", ["prettier", "--list-different", "."]).stdout.split("\n").filter(Boolean),
);

let base = BASE;
let baseTracked = run("git", ["ls-tree", "-r", "--name-only", base]);
let fetchedBase = null;
if (!baseTracked.ok && process.env.GITHUB_EVENT_PATH) {
  // `pull_request` runs check out a merge commit at depth 1; fetch the base side by sha.
  const baseSha = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).pull_request?.base
    ?.sha;
  if (baseSha) {
    fetchedBase = baseSha;
    run("git", ["fetch", "--quiet", "--depth=1", "origin", baseSha]);
    base = baseSha;
    baseTracked = run("git", ["ls-tree", "-r", "--name-only", base]);
  }
}
if (!baseTracked.ok) strictCheck(now);

// `prettier --stdin-filepath` always exits 0 (it prints the formatted text), so compare output.
const baseUnformatted = new Set();
for (const file of baseTracked.stdout.split("\n").filter(Boolean)) {
  if (!EXT.test(file)) continue;
  const src = run("git", ["show", `${base}:${file}`]);
  if (!src.ok) continue;
  const formatted = run("npx", ["prettier", "--stdin-filepath", file], src.stdout);
  if (!formatted.ok || formatted.stdout !== src.stdout) baseUnformatted.add(file);
}

const regressions = [...now].filter((f) => !baseUnformatted.has(f));
const fixed = [...baseUnformatted].filter((f) => !now.has(f));
console.log(
  `check-format: ${now.size} unformatted (${baseUnformatted.size} pre-existing on ${fetchedBase ? `${BASE} (${fetchedBase.slice(0, 7)})` : BASE}, ${regressions.length} new); ${fixed.length} fixed since ${BASE}.`,
);
if (regressions.length) {
  console.error("check-format: these files must be formatted (run `npm run format`):");
  for (const f of regressions) console.error(`  ${f}`);
  process.exit(1);
}
