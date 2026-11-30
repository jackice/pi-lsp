import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LanguageAdapter } from "./types.js";
import { isInside, parentDirectories } from "../core/paths.js";

export interface WorkspaceRoot {
  root: string;
  marker: string;
  markerPath: string;
}

export type RootResult =
  | { ok: true; value: WorkspaceRoot }
  | { ok: false; code: "E_ROOT" | "E_FILE"; message: string };

export async function resolveWorkspaceRoot(
  adapter: LanguageAdapter,
  filePath: string,
  worktreeRoot: string,
): Promise<RootResult> {
  const fileStat = await stat(filePath).catch(() => undefined);
  if (fileStat === undefined || !fileStat.isFile()) {
    return { ok: false, code: "E_FILE", message: `file not found: ${filePath}` };
  }
  const start = dirname(filePath);
  if (!isInside(start, worktreeRoot)) {
    return { ok: false, code: "E_FILE", message: "file is outside the canonical worktree" };
  }

  if (adapter.id === "go") {
    const goWork = await findNearest(start, worktreeRoot, "go.work");
    if (goWork !== undefined) return { ok: true, value: goWork };
    const goMod = await findNearest(start, worktreeRoot, "go.mod");
    if (goMod !== undefined) return { ok: true, value: goMod };
    return { ok: false, code: "E_ROOT", message: "no go.work or go.mod found" };
  }

  if (adapter.id === "rust") {
    const workspace = await findNearestWorkspaceCargo(start, worktreeRoot);
    if (workspace !== undefined) return { ok: true, value: workspace };
    const cargo = await findNearest(start, worktreeRoot, "Cargo.toml");
    if (cargo !== undefined) return { ok: true, value: cargo };
    return { ok: false, code: "E_ROOT", message: "no Cargo.toml found" };
  }

  for (const marker of adapter.rootMarkers) {
    const found = await findNearest(start, worktreeRoot, marker);
    if (found !== undefined) return { ok: true, value: found };
  }
  return { ok: false, code: "E_ROOT", message: `no ${adapter.rootMarkers.join(" / ")} found` };
}

async function findNearest(start: string, stopInclusive: string, marker: string): Promise<WorkspaceRoot | undefined> {
  for (const directory of parentDirectories(start, stopInclusive)) {
    const markerPath = join(directory, marker);
    if (await isFile(markerPath)) return { root: directory, marker, markerPath };
  }
  return undefined;
}

async function findNearestWorkspaceCargo(start: string, stopInclusive: string): Promise<WorkspaceRoot | undefined> {
  for (const directory of parentDirectories(start, stopInclusive)) {
    const markerPath = join(directory, "Cargo.toml");
    const content = await readFile(markerPath, "utf8").catch(() => undefined);
    if (content !== undefined && /^\s*\[workspace\]/m.test(content)) {
      return { root: directory, marker: "Cargo.toml", markerPath };
    }
  }
  return undefined;
}

async function isFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return info?.isFile() === true;
}
