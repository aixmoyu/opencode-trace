import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { safeRenameSync } from "../platform.js";

export function ownerExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // EPERM means the process may still be alive.
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// Publish a nonempty directory in one rename. A second rename cannot replace
// it. Each holder only removes its own unique file, even during crash recovery.
function unlock(path: string, owner: string) {
  try {
    unlinkSync(join(path, owner));
    rmdirSync(path);
  } catch (err) {
    if (
      !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(
        (err as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw err;
  }
}

async function lock(root: string) {
  const path = join(root, ".trace-lock");
  const owner = process.pid + "-" + randomUUID();
  const tmp = path + "." + owner + ".tmp";
  mkdirSync(tmp);
  try {
    writeFileSync(join(tmp, owner), "");
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        safeRenameSync(tmp, path);
        return () => unlock(path, owner);
      } catch (err) {
        if (
          !["ENOTEMPTY", "EEXIST", "EACCES", "EPERM"].includes(
            (err as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw err;
      }
      try {
        const [holder] = readdirSync(path);
        if (!holder) rmdirSync(path);
        else if (
          /^\d+-[0-9a-f-]{36}$/.test(holder) &&
          ownerExited(Number(holder.split("-")[0]))
        )
          unlock(path, holder);
      } catch (err) {
        if (
          !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(
            (err as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw err;
      }
      if (Date.now() > deadline)
        throw Object.assign(new Error("Trace storage busy. Retry shortly."), {
          statusCode: 409,
        });
      await delay(2 + Math.random() * 5);
    }
  } catch (error) {
    unlock(tmp, owner);
    throw error;
  }
}

// Only hold locks while changing reservations or deleting confirmed files.
// Network calls, streaming and background writes are protected by .pending.
export async function withStorageLocks<T>(
  dirs: string[],
  operation: () => T,
): Promise<T> {
  const roots = new Set(
    dirs.filter((dir) => existsSync(dir)).map((dir) => realpathSync(dir)),
  );
  const release: (() => void)[] = [];
  try {
    for (const root of [...roots].sort()) release.push(await lock(root));
    return await operation();
  } finally {
    let failure: unknown;
    for (const free of release.reverse()) {
      try {
        free();
      } catch (err) {
        failure ??= err;
      }
    }
    if (failure) throw failure;
  }
}
