import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { ensureDataDirs, insideDir, paths } from "@/lib/paths";

export type StagedImportFile = {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
};

/** Resolve a basename under staged-imports, or null if missing / unsafe. */
export function resolveStagedImport(fileName: string): string | null {
  const base = path.basename(fileName);
  if (!base || base !== fileName || !base.toLowerCase().endsWith(".csv")) return null;
  const full = path.join(paths.stagedImports, base);
  if (!insideDir(paths.stagedImports, full)) return null;
  return full;
}

export async function listStagedImports(): Promise<StagedImportFile[]> {
  await ensureDataDirs();
  let names: string[] = [];
  try {
    names = await readdir(paths.stagedImports);
  } catch {
    return [];
  }
  const rows: StagedImportFile[] = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".csv")) continue;
    const full = resolveStagedImport(name);
    if (!full) continue;
    try {
      const info = await stat(full);
      if (!info.isFile() || info.size <= 0) continue;
      rows.push({
        name,
        sizeBytes: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
    } catch {
      // skip vanished files
    }
  }
  rows.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return rows;
}
