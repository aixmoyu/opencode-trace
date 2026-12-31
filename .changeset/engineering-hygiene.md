---
"@opencode-trace/core": minor
"@opencode-trace/cli": minor
"@opencode-trace/plugin": patch
"@opencode-trace/viewer": minor
---

**CLI: `prune`, `delete`, `import` and `migrate` commands.**

- `opencode-trace prune --older-than <duration> [--keep-last <n>] [--dry-run] [--yes]` — delete sessions by age, preview the plan first. A session tree (a session and its sub-sessions) is removed as a whole: it is kept when any of its members is protected by `--keep-last`, and its age is that of its most recently active member. A tree in which any member has no readable timestamps, or has a record file that cannot be read, is never selected by age and is reported as skipped with the reason. A plan that would remove every session is refused unless `--keep-last` is given explicitly. Unknown options and extra arguments are rejected, and so is an empty `--keep-last` value.
- `opencode-trace delete <session-id>... [--dry-run] [--yes]` — delete sessions together with their sub-sessions. When both a parent and one of its sub-sessions are listed, the tree is deleted once.
- `opencode-trace import <file.zip>... [--to global|local] [--on-conflict prompt|rename|skip|overwrite] [--dry-run]` — import sessions exported with the viewer's export command. Imported records keep their original session IDs. Each file is imported independently and a summary is printed. `--dry-run` validates the archive and prints what would be imported, including the new IDs a `rename` would use, without writing anything. A session that already exists in the other storage (global vs. project) is reported as a conflict; `overwrite` only replaces a session that lives in the destination storage, so an import can never create a session that is split between the two storages.
- `opencode-trace migrate <session-id> --to global|local [--dry-run] [--yes]` — merge a session whose records were split between global (`~/.opencode-trace`) and project (`.opencode-trace`) storage into one location. Existing destination files are never overwritten. The plan lists every file that moves and how the two metadata files are merged: fields that exist only on the source side are carried over, `subSessions` lists are united, and differing values are reported with the side that is kept. Records move first and the merged metadata is written only after every record has landed; if any move fails the records that already moved are put back, so both storages are left unchanged. When the records move into project storage, the session's recording switch and storage preference also stay in global metadata, because that is where the plugin reads them.

**Viewer: trace toggles require POST.**

`/api/trace/enable` and `/api/trace/disable` now only accept `POST`. A plain `GET` returns `404`, so browser prefetch, link previews and crawlers can no longer switch recording on or off as a side effect. The viewer frontend already used `POST`; external scripts must switch from `curl <url>` to `curl -X POST <url>`.

**Tooling: ESLint and Prettier.**

`npm run lint` now runs a type check for the viewer frontend, lints every package and checks formatting. The ESLint warning budget is ratcheted at the current total across the repository, so new warnings fail CI while the existing ones can be paid down over time. The format check only flags files that are newly unformatted relative to `origin/main`, so it does not require reformatting the whole repository.
