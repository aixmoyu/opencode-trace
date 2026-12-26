import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { safeRenameSync } from "../platform.js";
import { inspectPending, isSessionId } from "./location.js";
import { withStorageLocks } from "./lock.js";
import { fileRevision } from "./revision.js";

type Recoverable = Extract<
  ReturnType<typeof inspectPending>,
  { state: "recoverable" }
>;
export function recoveryPlan(
  root: string,
  sessionId: string,
  pending: Recoverable,
) {
  const { files, reason } = pending;
  const sources = files.map((file) => [
    file,
    fileRevision(join(root, sessionId, file)),
  ]);
  const revision = createHash("sha256")
    .update(JSON.stringify([root, sessionId, reason, sources]))
    .digest("hex");
  return { sessionId, files, reason, revision };
}

export type RecoveryPlan = ReturnType<typeof recoveryPlan>;

// Re-discover the exact files under lock. Never accept paths from the client.
// Quarantine outside the session so subsequent deletion cannot erase evidence.
export function quarantinePending(
  sessionId: string,
  revision: string,
  roots: string[],
) {
  if (!isSessionId(sessionId)) throw new Error("Invalid session ID");
  return withStorageLocks(roots, () => {
    for (const root of roots) {
      const pending = inspectPending(root, sessionId);
      if (
        pending?.state !== "recoverable" ||
        recoveryPlan(root, sessionId, pending).revision !== revision
      )
        continue;
      const dir = join(root, sessionId);
      const destination = join(
        mkdtempSync(join(root, ".recovered-")),
        sessionId,
      );
      mkdirSync(destination);
      const moved: string[] = [];
      try {
        // The marker is last, so no sequence can be reused mid-move.
        for (const file of pending.files) {
          safeRenameSync(join(dir, file), join(destination, file));
          moved.push(file);
        }
      } catch (error) {
        for (const file of moved.reverse()) {
          if (!existsSync(join(dir, file)))
            safeRenameSync(join(destination, file), join(dir, file));
        }
        throw error;
      }
      return { destination, files: pending.files };
    }
    throw Object.assign(
      new Error("Reservation changed. Review the session again."),
      { statusCode: 409 },
    );
  });
}
