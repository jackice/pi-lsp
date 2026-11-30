import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allocateDataDir, reclaimStaleDataDirs } from "../../src/platform/jdtls-data.js";

const temporary: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-lsp-jdtls-"));
  temporary.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("jdtls data dir", () => {
  it("allocates an exclusive directory and releases it", async () => {
    const agentDir = await tempDir();
    const lease = await allocateDataDir(agentDir, "key-1");
    const info = await stat(lease.dir);
    expect(info.isDirectory()).toBe(true);
    await expect(allocateDataDir(agentDir, "key-1")).rejects.toThrow(/locked/);
    await lease.release();
    await expect(stat(lease.dir)).rejects.toMatchObject({ code: "ENOENT" });
    const again = await allocateDataDir(agentDir, "key-1");
    await again.release();
  });

  it("keeps fresh directories and reclaims only stale, reaped ones", async () => {
    const agentDir = await tempDir();
    const root = join(agentDir, "cache", "pi-lsp", "jdtls");
    await mkdir(root, { recursive: true });
    const stale = join(root, "stale");
    const fresh = join(root, "fresh");
    for (const [dir, startedAt] of [
      [stale, Date.now() - 25 * 60 * 60 * 1000],
      [fresh, Date.now()],
    ] as const) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        `${dir}.lock`,
        JSON.stringify({ pid: 999_999, pgid: 999_999, startedAt }),
      );
    }
    const reclaimed = await reclaimStaleDataDirs(agentDir);
    expect(reclaimed).toEqual(["stale"]);
    await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(fresh)).isDirectory()).toBe(true);
  });

  it("does not reclaim a stale directory while its process group is alive", async () => {
    const agentDir = await tempDir();
    const root = join(agentDir, "cache", "pi-lsp", "jdtls");
    const dir = join(root, "live");
    await mkdir(dir, { recursive: true });
    await writeFile(
      `${dir}.lock`,
      JSON.stringify({ pid: process.pid, pgid: process.pid, startedAt: Date.now() - 25 * 60 * 60 * 1000 }),
    );
    expect(await reclaimStaleDataDirs(agentDir)).toEqual([]);
    expect((await stat(dir)).isDirectory()).toBe(true);
    const lock = JSON.parse(await readFile(`${dir}.lock`, "utf8")) as { pid: number };
    expect(lock.pid).toBe(process.pid);
  });
});
