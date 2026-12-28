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
import { retryCleanup, safeRenameSync } from "../platform.js";
import { logger } from "../logger.js";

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
async function unlock(path: string, owner: string) {
  try {
    await retryCleanup(() => unlinkSync(join(path, owner)));
    await retryCleanup(() => rmdirSync(path));
  } catch (err) {
    if (
      !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(
        (err as NodeJS.ErrnoException).code ?? "",
      )
    )
      logger.warn("Failed to release trace storage lock", { path, error: String(err) });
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
        if (!holder) await retryCleanup(() => rmdirSync(path));
        else if (
          /^\d+-[0-9a-f-]{36}$/.test(holder) &&
          ownerExited(Number(holder.split("-")[0]))
        )
          await unlock(path, holder);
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
    await unlock(tmp, owner);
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
  const release: (() => Promise<void>)[] = [];
  try {
    for (const root of [...roots].sort()) release.push(await lock(root));
    return await operation();
  } finally {
    for (const free of release.reverse()) await free();
  }
}
