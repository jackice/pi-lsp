#!/usr/bin/env node
/** G3 基础资源与延迟证据：30 次 warm 查询 + 100 次生命周期。 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeConfig, parseUserConfig } from "../../src/config.js";
import { QueryService } from "../../src/core/query.js";
import { ServerManager } from "../../src/core/server-manager.js";

const fakeServer = fileURLToPath(new URL("../../test/fixtures/fake-lsp-server.mjs", import.meta.url));
const repo = fileURLToPath(new URL("../..", import.meta.url));
const outputDir = join(repo, "docs/acceptance/G3");
await mkdir(outputDir, { recursive: true });
const created = await mkdtemp(join(tmpdir(), "pi-lsp-bench-"));
const root = await realpath(created);
await writeFile(join(root, "tsconfig.json"), "{}");
await writeFile(join(root, "main.ts"), "const value = 1;\n");
const uri = `file://${join(root, "main.ts")}`;
const env = {
  FAKE_DEFINITION: JSON.stringify([
    { uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } } },
  ]),
};

function config(): ReturnType<typeof mergeConfig> {
  const user = parseUserConfig(
    { servers: { typescript: { command: [process.execPath, fakeServer], env } }, maxServers: 1 },
    "/tmp/lsp.json",
  ).config;
  return mergeConfig(user, {}, root);
}

function manager(ownerId: string): ServerManager {
  return new ServerManager({
    ownerId,
    agentDir: join(root, ".pi-lsp"),
    maxActive: 1,
    startupTimeoutMs: 5_000,
    idleTimeoutMs: 0,
    idleCheckMs: 0,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const report: Record<string, unknown> = { capturedAt: new Date().toISOString(), platform: process.platform, arch: process.arch };

try {
  const warmManager = manager("bench-warm");
  const query = new QueryService(warmManager);
  const context = { ownerId: "bench-warm", worktreeRoot: root, agentDir: join(root, ".pi-lsp"), config: config(), trusted: true };
  const warmups: number[] = [];
  let failures = 0;
  for (let index = 0; index < 30; index += 1) {
    const started = performance.now();
    const result = await query.execute({ action: "definition", file: "main.ts", line: 1, column: 7 }, context);
    const elapsed = performance.now() - started;
    if (result.status !== "ok") failures += 1;
    warmups.push(elapsed);
  }
  warmups.sort((a, b) => a - b);
  report.warm = {
    runs: warmups.length,
    failures,
    medianMs: Number(warmups[Math.floor(warmups.length / 2)]?.toFixed(2)),
    p95Ms: Number(warmups[Math.floor(warmups.length * 0.95)]?.toFixed(2)),
    maxMs: Number(warmups.at(-1)?.toFixed(2)),
  };
  await warmManager.dispose();
  query.dispose();

  const pids: number[] = [];
  const lifecycle: number[] = [];
  for (let index = 0; index < 100; index += 1) {
    const instance = manager(`bench-life-${index}`);
    const started = performance.now();
    const result = await instance.acquire({
      language: "typescript",
      root,
      worktreeRoot: root,
      config: config(),
      trusted: true,
    });
    if (!result.ok) {
      report.lifecycleFailure = { index, error: result.error.message };
      break;
    }
    pids.push(result.lease.server.pid);
    result.lease.release();
    await instance.dispose();
    lifecycle.push(performance.now() - started);
  }
  lifecycle.sort((a, b) => a - b);
  report.lifecycle = {
    runs: lifecycle.length,
    medianMs: Number(lifecycle[Math.floor(lifecycle.length / 2)]?.toFixed(2)),
    p95Ms: Number(lifecycle[Math.floor(lifecycle.length * 0.95)]?.toFixed(2)),
    maxMs: Number(lifecycle.at(-1)?.toFixed(2)),
    aliveAfter: pids.filter(alive).length,
  };
} finally {
  await rm(created, { recursive: true, force: true });
}

await writeFile(join(outputDir, "bench.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
