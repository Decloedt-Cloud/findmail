import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync, mkdirSync } from "fs";
import path from "path";
import type { IcpBuildProgress } from "@/lib/imports/icp-build-progress-types";
import { paths } from "@/lib/paths";

export type { IcpBuildPhase, IcpBuildProgress } from "@/lib/imports/icp-build-progress-types";

export const ICP_BUILD_LOCK_PATH = path.join(paths.stagedImports, ".icp-import.lock");
export const ICP_BUILD_PROGRESS_PATH = path.join(paths.stagedImports, ".icp-import.progress.json");

/** Drop a lock left by a crashed process after this age. */
export const ICP_BUILD_STALE_LOCK_MS = 6 * 60 * 60 * 1000;

function lockHolderAlive(lockPath: string): boolean {
  try {
    const firstLine = readFileSync(lockPath, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
    const pid = Number(firstLine);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null;
    return code !== "ESRCH";
  }
}

export function isIcpBuildLockHeld(): boolean {
  if (!existsSync(ICP_BUILD_LOCK_PATH)) return false;
  try {
    const age = Date.now() - statSync(ICP_BUILD_LOCK_PATH).mtimeMs;
    if (age >= ICP_BUILD_STALE_LOCK_MS) return false;
    return lockHolderAlive(ICP_BUILD_LOCK_PATH);
  } catch {
    return false;
  }
}

export function readIcpBuildProgress(): IcpBuildProgress | null {
  try {
    if (!existsSync(ICP_BUILD_PROGRESS_PATH)) return null;
    const raw = JSON.parse(readFileSync(ICP_BUILD_PROGRESS_PATH, "utf8")) as IcpBuildProgress;
    if (!raw || typeof raw !== "object" || !raw.status || !raw.updatedAt) return null;
    return raw;
  } catch {
    return null;
  }
}

/** Progress shown in the Import UI (running builds + recent terminal states). */
export function getIcpBuildProgressForUi(): IcpBuildProgress | null {
  const progress = readIcpBuildProgress();
  if (!progress) return null;

  if (progress.status === "running") {
    if (!isIcpBuildLockHeld()) {
      // Crashed mid-run — hide so the card does not look stuck forever.
      clearIcpBuildProgress();
      return null;
    }
    return progress;
  }

  const updated = Date.parse(progress.updatedAt);
  if (!Number.isFinite(updated)) return null;
  // Keep the last outcome visible for an hour so a finished cron is still explainable.
  if (Date.now() - updated > 60 * 60 * 1000) return null;
  return progress;
}

export function writeIcpBuildProgress(progress: IcpBuildProgress) {
  mkdirSync(paths.stagedImports, { recursive: true });
  writeFileSync(ICP_BUILD_PROGRESS_PATH, `${JSON.stringify(progress)}\n`, "utf8");
}

export function clearIcpBuildProgress() {
  try {
    unlinkSync(ICP_BUILD_PROGRESS_PATH);
  } catch {
    // already gone
  }
}

export function patchIcpBuildProgress(
  base: IcpBuildProgress,
  patch: Partial<Omit<IcpBuildProgress, "startedAt" | "source" | "updatedAt">>,
): IcpBuildProgress {
  const next: IcpBuildProgress = {
    ...base,
    ...patch,
    startedAt: base.startedAt,
    source: base.source,
    updatedAt: new Date().toISOString(),
    search: patch.search ?? base.search,
    enrich: patch.enrich ?? base.enrich,
    queued: patch.queued ?? base.queued,
  };
  writeIcpBuildProgress(next);
  return next;
}
