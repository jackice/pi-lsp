import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerManager } from "../../src/core/server-manager.js";
import { mergeConfig, parseUserConfig, type EffectiveConfig } from "../../src/config.js";

const fakeServer = fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url));
const temporary: string[] = [];
const managers: ServerManager[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-lsp-manager-"));
  temporary.push(dir);
  return dir;
}

function configWith(root: string, env: Record<string, string>): EffectiveConfig {
  const user = parseUserConfig(
    { servers: { typescript: { command: [process.execPath, fakeServer], env } } },
    "/tmp/lsp.json",
  ).config;
  return mergeConfig(user, {}, root);
}

function request(root: string, env: Record<string, string> = {}): {
  language: "typescript";
  root: string;
  worktreeRoot: string;
  config: EffectiveConfig;
  trusted: boolean;
} {
  return {
    language: "typescript",
    root,
    worktreeRoot: root,
    config: configWith(root, env),
    trusted: true,
  };
}

function manager(root: string, overrides: Partial<ConstructorParameters<typeof ServerManager>[0]> = {}): ServerManager {
  const created = new ServerManager({
    ownerId: "test-owner",
    agentDir: root,
    startupTimeoutMs: 3_000,
    maxActive: 2,
    idleTimeoutMs: 0,
    idleCheckMs: 0,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    ...overrides,
  });
  managers.push(created);
  return created;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitClockTick(): Promise<void> {
  const start = Date.now();
  while (Date.now() <= start) await immediate();
}

function attemptsSize(instance: ServerManager): number {
  const value: unknown = Reflect.get(instance, "attempts");
  if (!(value instanceof Map)) throw new Error("attempts map is missing");
  return value.size;
}

function evictIdle(instance: ServerManager, idleTimeoutMs: number): Promise<void> {
  const method: unknown = Reflect.get(instance, "evictIdle");
  if (typeof method !== "function") throw new Error("evictIdle is missing");
  const result: unknown = Reflect.apply(method, instance, [idleTimeoutMs]);
  if (!(result instanceof Promise)) throw new Error("evictIdle did not return a promise");
  return result as Promise<void>;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((instance) => instance.dispose()));
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ServerManager", () => {
  it("starts one server and reuses it for concurrent acquires", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const [first, second] = await Promise.all([
      instance.acquire(request(root)),
      instance.acquire(request(root)),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.lease.generation).toBe(1);
    expect(second.lease.generation).toBe(1);
    expect(first.lease.server.pid).toBe(second.lease.server.pid);
    expect(instance.status()).toHaveLength(1);
    first.lease.release();
    second.lease.release();
  });

  it("reports initialize failures and backs off", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root, { FAKE_INIT_ERROR: "1" }));
    expect(first).toMatchObject({ ok: false, error: { code: "E_START" } });
    const second = await instance.acquire(request(root, { FAKE_INIT_ERROR: "1" }));
    expect(second).toMatchObject({ ok: false, error: { code: "E_UNAVAILABLE" } });
  });

  it("times out a slow initialize and reclaims the process", async () => {
    const root = await tempDir();
    const instance = manager(root, { startupTimeoutMs: 100 });
    const result = await instance.acquire(request(root, { FAKE_INIT_DELAY_MS: "2000" }));
    expect(result).toMatchObject({ ok: false, error: { code: "E_TIMEOUT" } });
    expect(instance.status()).toEqual([]);
  });

  it("reclaims a server that crashes during initialize", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const result = await instance.acquire(request(root, { FAKE_CRASH: "1" }));
    expect(result).toMatchObject({ ok: false, error: { code: "E_START" } });
    expect(instance.status()).toEqual([]);
  });

  it("reloads with a new generation", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    first.lease.release();
    const reloaded = await instance.reload(request(root));
    expect(reloaded.ok).toBe(true);
    if (!reloaded.ok) return;
    expect(reloaded.lease.generation).toBe(2);
    expect(reloaded.lease.server.pid).not.toBe(first.lease.server.pid);
    reloaded.lease.release();
  });

  it("waits for active leases before stopping on reload", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const oldPid = first.lease.server.pid;
    let settled = false;
    const reloaded = instance.reload(request(root));
    void reloaded.then(() => {
      settled = true;
    });
    await delay(150);
    expect(settled).toBe(false);
    expect(alive(oldPid)).toBe(true);
    first.lease.release();
    const result = await reloaded;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lease.generation).toBe(2);
    expect(result.lease.server.pid).not.toBe(oldPid);
    expect(alive(oldPid)).toBe(false);
    result.lease.release();
  });

  it("cancels reload while waiting for leases and keeps the server usable", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const oldPid = first.lease.server.pid;
    const controller = new AbortController();
    const reloaded = instance.reload(request(root), controller.signal);
    await delay(100);
    controller.abort();
    await expect(reloaded).resolves.toMatchObject({ ok: false, error: { code: "E_CANCELLED" } });
    expect(alive(oldPid)).toBe(true);
    first.lease.release();
    const next = await instance.acquire(request(root));
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.lease.server.pid).toBe(oldPid);
    expect(next.lease.generation).toBe(1);
    next.lease.release();
  });

  it("does not stop a server when reload is already cancelled", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const oldPid = first.lease.server.pid;
    first.lease.release();
    const controller = new AbortController();
    controller.abort();
    const result = await instance.reload(request(root), controller.signal);
    expect(result).toMatchObject({ ok: false, error: { code: "E_CANCELLED" } });
    expect(alive(oldPid)).toBe(true);
    expect(instance.status()[0]).toMatchObject({ pid: oldPid, generation: 1, state: "READY" });
    const next = await instance.acquire(request(root));
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.lease.server.pid).toBe(oldPid);
    next.lease.release();
  });

  it("repeated reloads leave a single live server", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    let previousPid = first.lease.server.pid;
    first.lease.release();
    for (let round = 0; round < 3; round += 1) {
      const reloaded = await instance.reload(request(root));
      expect(reloaded.ok).toBe(true);
      if (!reloaded.ok) return;
      expect(alive(previousPid)).toBe(false);
      expect(instance.status()).toHaveLength(1);
      previousPid = reloaded.lease.server.pid;
      reloaded.lease.release();
    }
  });

  it("keeps draining while another concurrent reload is waiting", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const controller = new AbortController();
    const cancelledReload = instance.reload(request(root), controller.signal);
    const activeReload = instance.reload(request(root));
    await delay(50);
    controller.abort();
    await expect(cancelledReload).resolves.toMatchObject({ ok: false, error: { code: "E_CANCELLED" } });
    let borrowedSettled = false;
    const borrowed = instance.acquire(request(root));
    void borrowed.then(() => {
      borrowedSettled = true;
    });
    await delay(100);
    expect(borrowedSettled).toBe(false);
    first.lease.release();
    const [reloaded, extra] = await Promise.all([activeReload, borrowed]);
    expect(reloaded.ok).toBe(true);
    expect(extra.ok).toBe(true);
    if (reloaded.ok) reloaded.lease.release();
    if (extra.ok) extra.lease.release();
  });

  it("aborts an acquire that is waiting for a draining server", async () => {
    const root = await tempDir();
    const instance = manager(root, { reloadDrainTimeoutMs: 2_000 });
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const reloading = instance.reload(request(root));
    await delay(50);
    const controller = new AbortController();
    const started = Date.now();
    const waiting = instance.acquire(request(root), controller.signal);
    await delay(50);
    controller.abort();
    const result = await waiting;
    expect(result).toMatchObject({ ok: false, error: { code: "E_CANCELLED" } });
    expect(Date.now() - started).toBeLessThan(500);
    first.lease.release();
    const reloaded = await reloading;
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) reloaded.lease.release();
  });

  it("does not wedge waiting acquires when the server crashes during drain", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const reloading = instance.reload(request(root));
    await delay(50);
    const waiter = instance.acquire(request(root));
    await delay(50);
    await expect(first.lease.server.client.request("test/crash", {})).rejects.toBeDefined();
    first.lease.release();
    const started = Date.now();
    const [reloadedResult, waitedResult] = await Promise.all([reloading, waiter]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(reloadedResult).toMatchObject({ ok: false, error: { code: "E_UNAVAILABLE" } });
    expect(waitedResult).toMatchObject({ ok: false, error: { code: "E_UNAVAILABLE" } });
  });

  it("does not start a server when the acquire is cancelled during eviction", async () => {
    const rootA = await tempDir();
    const rootB = await tempDir();
    const instance = manager(rootA, { maxActive: 1 });
    const first = await instance.acquire(request(rootA));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const hookStarted = Promise.withResolvers<void>();
    const hookRelease = Promise.withResolvers<void>();
    first.lease.server.beforeStop.add(() => {
      hookStarted.resolve();
      return hookRelease.promise;
    });
    first.lease.release();
    const controller = new AbortController();
    const pending = instance.acquire(request(rootB), controller.signal);
    await hookStarted.promise;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "E_CANCELLED" } });
    hookRelease.resolve();
    await vi.waitFor(() => {
      expect(attemptsSize(instance)).toBe(0);
    });
    expect(instance.status()).toEqual([]);
  });

  it("does not stop an idle server that became leased during eviction", async () => {
    const rootA = await tempDir();
    const rootB = await tempDir();
    const instance = manager(rootA, { maxActive: 2 });
    const first = await instance.acquire(request(rootA));
    const second = await instance.acquire(request(rootB));
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const hookStarted = Promise.withResolvers<void>();
    const hookRelease = Promise.withResolvers<void>();
    first.lease.server.beforeStop.add(() => {
      hookStarted.resolve();
      return hookRelease.promise;
    });
    first.lease.release();
    second.lease.release();
    await waitClockTick();
    const eviction = evictIdle(instance, 0);
    await hookStarted.promise;
    const acquired = await instance.acquire(request(rootB));
    expect(acquired.ok).toBe(true);
    hookRelease.resolve();
    await eviction;
    expect(second.lease.server.isAlive()).toBe(true);
    if (acquired.ok) acquired.lease.release();
  });

  it("stops a leased server after the reload drain timeout", async () => {
    const root = await tempDir();
    const instance = manager(root, { reloadDrainTimeoutMs: 100 });
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const oldPid = first.lease.server.pid;
    const started = Date.now();
    const result = await instance.reload(request(root));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
    expect(alive(oldPid)).toBe(false);
    expect(result.lease.generation).toBe(2);
    first.lease.release();
    result.lease.release();
  });

  it("disposes all owned processes", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const result = await instance.acquire(request(root, { FAKE_CHILD: "1" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const pid = result.lease.server.pid;
    result.lease.release();
    await instance.dispose();
    expect(alive(pid)).toBe(false);
    expect(instance.status()).toEqual([]);
  });

  it("evicts the least recently used unleased server", async () => {
    const root = await tempDir();
    const instance = manager(root, { maxActive: 1 });
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    first.lease.release();
    const firstPid = first.lease.server.pid;
    const otherRoot = await tempDir();
    const second = await instance.acquire(request(otherRoot));
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.lease.server.pid).not.toBe(firstPid);
    expect(alive(firstPid)).toBe(false);
    second.lease.release();
  });

  it("reclaims a server that exits after READY and allows a new generation", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const pid = first.lease.server.pid;
    first.lease.release();
    await expect(first.lease.server.client.request("test/crash", {})).rejects.toBeDefined();
    await vi.waitFor(() => {
      expect(instance.status()).toEqual([]);
      expect(alive(pid)).toBe(false);
    });
    // 真实等待首次失败退避（1s）结束；这里验证的是退避后的新 generation。
    await delay(1_100);
    const second = await instance.acquire(request(root));
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.lease.generation).toBe(2);
    second.lease.release();
  });

  it("returns E_START instead of crashing on a bad executable", async () => {
    const root = await tempDir();
    const program = join(root, "bad-server");
    await writeFile(program, "#!/definitely/missing/interpreter\n");
    await chmod(program, 0o755);
    const canonicalRoot = await realpath(root);
    const user = parseUserConfig(
      { projects: { [canonicalRoot]: { servers: { typescript: { command: [program] } } } } },
      "/tmp/lsp.json",
    ).config;
    const instance = manager(root, { startupTimeoutMs: 1_000 });
    const result = await instance.acquire({
      language: "typescript",
      root,
      worktreeRoot: root,
      config: mergeConfig(user, {}, canonicalRoot),
      trusted: true,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "E_START" } });
    expect(instance.status()).toEqual([]);
  });

  it("bounds beforeStop hooks during dispose", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const result = await instance.acquire(request(root));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    result.lease.server.beforeStop.add(() => new Promise(() => undefined));
    const started = Date.now();
    await instance.dispose();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("continues cleanup when a stop hook throws synchronously", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const result = await instance.acquire(request(root));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const pid = result.lease.server.pid;
    let nextRan = false;
    result.lease.server.beforeStop.add(() => {
      throw new Error("hook failed");
    });
    result.lease.server.beforeStop.add(() => {
      nextRan = true;
    });
    result.lease.release();
    await instance.dispose();
    expect(nextRan).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(instance.status()).toEqual([]);
  });

  it("returns E_BUSY when all active servers hold leases", async () => {
    const root = await tempDir();
    const other = await tempDir();
    const instance = manager(root, { maxActive: 1 });
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await instance.acquire(request(other));
    expect(second).toMatchObject({ ok: false, error: { code: "E_BUSY" } });
    first.lease.release();
  });

  it("does not back off after a capacity rejection", async () => {
    const root = await tempDir();
    const other = await tempDir();
    const instance = manager(root, { maxActive: 1 });
    const first = await instance.acquire(request(root));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const blocked = await instance.acquire(request(other));
    expect(blocked).toMatchObject({ ok: false, error: { code: "E_BUSY" } });
    first.lease.release();
    const retried = await instance.acquire(request(other));
    expect(retried.ok).toBe(true);
    if (retried.ok) retried.lease.release();
  });

  it("cancels a queued start while another start is in flight", async () => {
    const root = await tempDir();
    const other = await tempDir();
    const instance = manager(root, { maxActive: 1 });
    const firstPending = instance.acquire(request(root, { FAKE_INIT_DELAY_MS: "800" }));
    const controller = new AbortController();
    const secondPending = instance.acquire(request(other), controller.signal);
    controller.abort();
    await expect(secondPending).resolves.toMatchObject({ ok: false, error: { code: "E_CANCELLED" } });
    const first = await firstPending;
    expect(first.ok).toBe(true);
    if (first.ok) first.lease.release();
  });

  it("cancels an in-flight start when the waiter aborts", async () => {
    const root = await tempDir();
    const instance = manager(root);
    const controller = new AbortController();
    const pending = instance.acquire(request(root, { FAKE_INIT_DELAY_MS: "2000" }), controller.signal);
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "E_CANCELLED" } });
    await instance.dispose();
    expect(instance.status()).toEqual([]);
  });
});
