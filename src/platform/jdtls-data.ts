import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

export interface DataDirLease {
  dir: string;
  release(): Promise<void>;
}

interface LockInfo {
  pid: number;
  pgid?: number;
  startedAt: number;
}

const LOCK_STALE_MS = 24 * 60 * 60 * 1000;

export async function allocateDataDir(agentDir: string, key: string): Promise<DataDirLease> {
  const root = join(agentDir, "cache", "pi-lsp", "jdtls");
  await mkdir(root, { recursive: true });
  const name = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const dir = join(root, name);
  const lockPath = `${dir}.lock`;
  await mkdir(dir, { recursive: true });
  const handle = await open(lockPath, "wx").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`jdtls data dir is locked: ${name}`);
    }
    throw error;
  });
  await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() } satisfies LockInfo));
  await handle.close();
  let released = false;
  return {
    dir,
    release: async () => {
      if (released) return;
      released = true;
      await rm(dir, { recursive: true, force: true });
      await rm(lockPath, { force: true });
    },
  };
}

/** 仅回收超过 24h 且能证明旧进程组已退出的目录。 */
export async function reclaimStaleDataDirs(agentDir: string, now = Date.now()): Promise<string[]> {
  const root = join(agentDir, "cache", "pi-lsp", "jdtls");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const reclaimed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const lockPath = `${dir}.lock`;
    const info = await readLock(lockPath);
    if (info === undefined) continue;
    if (now - info.startedAt < LOCK_STALE_MS) continue;
    if (info.pgid !== undefined && groupAlive(info.pgid)) continue;
    if (processAlive(info.pid)) continue;
    await rm(dir, { recursive: true, force: true });
    await rm(lockPath, { force: true });
    reclaimed.push(entry.name);
  }
  return reclaimed;
}

export async function writeDataDirLock(dir: string, pgid: number): Promise<void> {
  const temp = `${dir}.lock.${process.pid}.tmp`;
  const handle = await open(temp, "w");
  await handle.writeFile(JSON.stringify({ pid: process.pid, pgid, startedAt: Date.now() } satisfies LockInfo));
  await handle.close();
  await rename(temp, `${dir}.lock`);
}

async function readLock(path: string): Promise<LockInfo | undefined> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const pid = Reflect.get(value, "pid");
    const startedAt = Reflect.get(value, "startedAt");
    const pgid = Reflect.get(value, "pgid");
    if (typeof pid !== "number" || typeof startedAt !== "number") return undefined;
    return { pid, startedAt, ...(typeof pgid === "number" ? { pgid } : {}) };
  } catch {
    return undefined;
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
