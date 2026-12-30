// Prettier gate for CI and `npm run lint`.
//
// The repository predates Prettier, so ~150 files are not yet formatted. Reformatting them in
// one commit would bury the lint rollout in noise, so the gate is a ratchet:
//   * files that were already unformatted on the base branch are reported but do not fail;
//   * a newly unformatted file fails the run.
// `npm run format` formats everything, after which the baseline shrinks to zero.
import { execFileSync } from "node:child_process";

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

const now = new Set(
  run("npx", ["prettier", "--list-different", "."]).stdout.split("\n").filter(Boolean),
);
const baseTracked = run("git", ["ls-tree", "-r", "--name-only", BASE]);
if (!baseTracked.ok) {
  console.error(`check-format: could not resolve ${BASE}; running a strict check instead.`);
  if (now.size) {
    console.error(`check-format: ${now.size} file(s) are not formatted. Run \`npm run format\`.`);
    for (const f of now) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log("check-format: all files formatted.");
  process.exit(0);
}

// `prettier --stdin-filepath` always exits 0 (it prints the formatted text), so compare output.
const baseUnformatted = new Set();
for (const file of baseTracked.stdout.split("\n").filter(Boolean)) {
  if (!EXT.test(file)) continue;
  const src = run("git", ["show", `${BASE}:${file}`]);
  if (!src.ok) continue;
  const formatted = run("npx", ["prettier", "--stdin-filepath", file], src.stdout);
  if (!formatted.ok || formatted.stdout !== src.stdout) baseUnformatted.add(file);
}

const regressions = [...now].filter((f) => !baseUnformatted.has(f));
const fixed = [...baseUnformatted].filter((f) => !now.has(f));
console.log(
  `check-format: ${now.size} unformatted (${baseUnformatted.size} pre-existing on ${BASE}, ${regressions.length} new); ${fixed.length} fixed since ${BASE}.`,
);
if (regressions.length) {
  console.error("check-format: these files must be formatted (run `npm run format`):");
  for (const f of regressions) console.error(`  ${f}`);
  process.exit(1);
}
