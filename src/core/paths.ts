import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function isInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export async function canonicalize(path: string): Promise<string | undefined> {
  return realpath(path).catch(() => undefined);
}

export function canonicalJoin(root: string, relativePath: string): string | undefined {
  if (isAbsolute(relativePath)) return undefined;
  const joined = resolve(root, relativePath);
  return isInside(joined, root) ? joined : undefined;
}

export function toFileUri(path: string): string {
  return pathToFileURL(path).href;
}

export function fromFileUri(uri: string): string {
  return fileURLToPath(uri);
}

export function displayPath(worktreeRoot: string, path: string): string {
  if (isInside(path, worktreeRoot)) {
    const rel = relative(worktreeRoot, path);
    return rel.length === 0 ? "." : rel.split(sep).join("/");
  }
  return path;
}

export function parentDirectories(start: string, stopInclusive: string): string[] {
  const result: string[] = [];
  let current = start;
  for (;;) {
    result.push(current);
    if (current === stopInclusive) break;
    const parent = dirname(current);
    if (parent === current || !isInside(parent, stopInclusive)) break;
    current = parent;
  }
  return result;
}
