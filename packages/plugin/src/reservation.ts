import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { store, logger } from "@opencode-trace/core";
import { join } from "node:path";

function names(dir: string) {
  try {
    return readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export function release(dir: string, seq: number) {
  try {
    unlinkSync(join(dir, seq + ".pending"));
  } catch {
    /* A stale reservation is safer than reusing an unfinished ID. */
  }
}

export function claim(dir: string, seq: number) {
  try {
    writeFileSync(join(dir, seq + ".pending"), String(process.pid), {
      flag: "wx",
    });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

// Called under the storage lock, and only for an existing backup. Empty
// reservations from older versions have no owner, so require a completed
// fallback with no temporary writes before reclaiming those.
export function claimRecovery(dir: string, seq: number) {
  if (claim(dir, seq)) return true;
  const marker = join(dir, seq + ".pending");
  let owner: string;
  try {
    owner = readFileSync(marker, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return claim(dir, seq);
    throw error;
  }
  const stale =
    owner === ""
      ? !names(dir).some(
          (name) => name.startsWith(seq + ".") && name.endsWith(".tmp"),
        )
      : store.ownerExited(Number(owner));
  if (!stale) {
    logger.warn(
      "Fallback recovery deferred for an active or unknown reservation",
      { seq },
    );
    return false;
  }
  logger.warn("Reclaiming abandoned fallback reservation", { seq });
  release(dir, seq);
  return claim(dir, seq);
}

// A directory listing gives only a lower bound. Claim the number exclusively,
// then recheck the files in case a different process has just committed it.
export function reserve(root: string, session: string, preferred?: number) {
  const dir = join(root, session);
  mkdirSync(dir, { recursive: true });
  let last = 0;
  for (const file of names(dir)) {
    const match = /^(\d+)\.(json|parsed|sse|pending)$/.exec(file);
    if (match) last = Math.max(last, Number(match[1]));
  }
  const backup = new RegExp("^" + session + "-([0-9]+)-[0-9]+[.]json$");
  for (const file of names(join(root, "fallback"))) {
    const match = backup.exec(file);
    if (match) last = Math.max(last, Number(match[1]));
  }
  for (
    let seq = preferred ?? last + 1;
    Number.isSafeInteger(seq);
    seq = Math.max(last, seq) + 1
  ) {
    if (!claim(dir, seq)) continue;
    if (
      !["json", "sse", "parsed"].some((ext) =>
        existsSync(join(dir, seq + "." + ext)),
      ) &&
      !names(join(root, "fallback")).some(
        (name) =>
          name.startsWith(session + "-" + seq + "-") && backup.test(name),
      )
    ) {
      return seq;
    }
    release(dir, seq);
  }
  throw new Error("No free trace sequence number");
}
