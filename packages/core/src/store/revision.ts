import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionMember } from "./members.js";

// A directory can be deleted and recreated with the same inode and coarse
// timestamps. This local nonce never travels with a ZIP or a restored copy.
export const GENERATION = ".generation";

export function fileRevision(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return [
    stat.dev,
    stat.ino,
    stat.birthtimeNs,
    stat.ctimeNs,
    stat.mtimeNs,
    stat.size,
  ].join(":");
}

// Called under the storage locks. A delayed callback may only resume
// against an existing generation. It must never recreate a deleted directory.
export function sessionGeneration(dir: string, create = false) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const marker = join(dir, GENERATION);
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (!stat && create) writeFileSync(marker, randomUUID(), { flag: "wx" });
  else if (!stat?.isFile() || stat.size !== 36) return;
  return readFileSync(marker, "utf8");
}

// Both preview and confirmation run under the storage locks. Derived files
// can be refreshed merely by opening the Viewer and need no confirmation.
export function deletionRevision(member: SessionMember, preview: boolean) {
  const dir = join(member.traceDir, member.id);
  const generation = sessionGeneration(dir, preview);
  if (!generation)
    throw new Error("Session tree changed. Review the deletion again.");
  const digest = createHash("sha256").update(generation);
  for (const name of readdirSync(dir).sort()) {
    if (
      name === "timeline.ndjson" ||
      /^\d+\.parsed$/.test(name) ||
      name.endsWith(".tmp")
    )
      continue;
    digest.update(JSON.stringify([name, fileRevision(join(dir, name))]));
  }
  for (const file of member.backups)
    digest.update(
      JSON.stringify([
        file,
        fileRevision(join(member.traceDir, "fallback", file)),
      ]),
    );
  return digest.digest("hex");
}
