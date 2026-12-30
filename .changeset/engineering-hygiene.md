---
"@opencode-trace/core": minor
"@opencode-trace/cli": minor
"@opencode-trace/plugin": patch
"@opencode-trace/viewer": minor
---

**CLI: `prune`, `delete`, `import` and `migrate` commands.**

- `opencode-trace prune [--dry-run] [--yes] [--before <date>] [--last-activity-before <date>] [--keep-last <n>] [--keep-days <n>] [--larger-than <size>] [--include <glob>]... [--exclude <glob>]...` — select sessions by age, last activity, size or name pattern, preview the plan, then delete them. Safety rules: `--keep-last` and `--keep-days` always protect the newest sessions even when another rule matches them; a filter that would delete every session is refused unless `--keep-last` is given explicitly.
- `opencode-trace delete <session-id>... [--yes]` — delete sessions and their sub-sessions after confirmation.
- `opencode-trace import <file.zip>...` — import sessions exported with the viewer's export command. Imported records keep their original session IDs; importing into a different trace directory works without rewriting the archive.
- `opencode-trace migrate <session-id> --to global|local [--dry-run] [--yes]` — merge a session whose records were split between global (`~/.opencode-trace`) and project (`.opencode-trace`) storage into one location. The plan lists every file that will move and any files that already exist in the destination; existing destination files are never overwritten.

**Viewer: trace toggles require POST.**

`/api/trace/enable` and `/api/trace/disable` now only accept `POST`. A plain `GET` returns `404`, so browser prefetch, link previews and crawlers can no longer switch recording on or off as a side effect. The viewer frontend already used `POST`; external scripts must switch from `curl <url>` to `curl -X POST <url>`.

**Tooling: ESLint and Prettier.**

`npm run lint` now lints every package and checks formatting. The ESLint budget is ratcheted: it starts at the current warning count, so new warnings fail CI while the existing ones can be paid down over time. The format check only flags files that are newly unformatted relative to `origin/main`, so it does not require reformatting the whole repository.
