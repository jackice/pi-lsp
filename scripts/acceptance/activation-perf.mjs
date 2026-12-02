#!/usr/bin/env node
/**
 * P4 性能门禁：A（基线默认关闭）/ A-explicit（基线显式）/ B（新版关闭）/ C（新版配置开启）。
 * 需要 PI_LSP_BASELINE_DIST。证据写入 PI_ACTIVATION_EVIDENCE_DIR 或独立临时目录。
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const repo = new URL("../..", import.meta.url).pathname;
const provider = join(repo, "test/pi/fake-provider.mjs");
const newDist = join(repo, "dist/index.js");
const baselineDist = process.env.PI_LSP_BASELINE_DIST;
if (baselineDist === undefined) {
  console.error("PI_LSP_BASELINE_DIST must point at the baseline dist/index.js");
  process.exit(2);
}
const evidence = process.env.PI_ACTIVATION_EVIDENCE_DIR ?? (await mkdtemp(join(tmpdir(), "pi-lsp-perf-")));
await mkdir(evidence, { recursive: true });
await rm(join(evidence, "runs"), { recursive: true, force: true });
console.log(`evidence: ${evidence}`);

const workspace = await mkdtemp(join(tmpdir(), "pi-lsp-perf-ws-"));
await mkdir(join(workspace, "src"), { recursive: true });
await writeFile(join(workspace, "src/main.ts"), "const value = 1;\n");
await writeFile(join(workspace, "tsconfig.json"), "{}");
const agents = {};
for (const [name, enabled] of [["off", false], ["on", true]]) {
  agents[name] = await mkdtemp(join(tmpdir(), `pi-lsp-perf-${name}-`));
  await writeFile(join(agents[name], "lsp.json"), JSON.stringify({ enabled }));
}

const arms = {
  A: { dist: baselineDist, agent: agents.off, flag: false },
  "A-explicit": { dist: baselineDist, agent: agents.off, flag: true },
  B: { dist: newDist, agent: agents.off, flag: false },
  C: { dist: newDist, agent: agents.on, flag: false },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function descendants(pid) {
  try {
    const out = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim();
    if (out === "") return [];
    return out.split("\n").flatMap((child) => [Number(child), ...descendants(Number(child))]);
  } catch {
    return [];
  }
}

async function rssOf(pid) {
  try {
    const { stdout } = await new Promise((resolve, reject) => {
      const child = spawn("ps", ["-o", "rss=", "-p", String(pid)]);
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("close", (code) => (code === 0 ? resolve({ stdout: out }) : reject(new Error("ps failed"))));
    });
    const value = Number(stdout.trim());
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

async function measure(arm, index) {
  const capture = join(evidence, `runs/${arm}-${index}.jsonl`);
  await mkdir(join(evidence, "runs"), { recursive: true });
  await rm(capture, { force: true });
  const args = [
    "--no-extensions",
    "-e",
    provider,
    "-e",
    arms[arm].dist,
    "--provider",
    "faux",
    "--model",
    "faux-1",
    "--approve",
    "--no-builtin-tools",
    "--no-session",
    ...(arms[arm].flag ? ["--lsp"] : []),
    "-p",
    "run lsp status",
  ];
  const started = performance.now();
  const child = spawn(process.env.PI_CLI ?? "pi", args, {
    cwd: workspace,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: arms[arm].agent,
      PI_LSP_CAPTURE: capture,
      PI_ACTIVATION_HOLD_MS: "300",
    },
  });
  const closed = new Promise((resolve) => child.on("close", resolve));
  let rss;
  let processCount;
  let first;
  for (let waited = 0; waited < 30_000; waited += 5) {
    const size = await stat(capture).then((value) => value.size).catch(() => 0);
    if (size > 0) {
      first = performance.now();
      rss ??= await rssOf(child.pid);
      processCount ??= descendants(child.pid).length;
      if (rss !== undefined && processCount !== undefined) break;
    }
    if (child.exitCode !== null) break;
    await sleep(5);
  }
  const code = await closed;
  const elapsed = first === undefined ? undefined : first - started;
  const line = (await readFile(capture, "utf8").catch(() => "")).trim().split("\n")[0];
  const row = line === undefined || line === "" ? undefined : JSON.parse(line);
  return {
    arm,
    index,
    elapsedMs: elapsed,
    rssKb: rss,
    processCount,
    exit: code,
    toolNames: row?.toolNames ?? [],
    toolBytes: row === undefined ? 0 : Buffer.byteLength(JSON.stringify(row.tools), "utf8"),
  };
}

const samples = [];
for (let round = 0; round < 5; round += 1) {
  for (const arm of Object.keys(arms)) await measure(arm, `warm-${round}`);
}
for (let round = 0; round < 30; round += 1) {
  const order = round % 2 === 0 ? ["A", "A-explicit", "B", "C"] : ["C", "B", "A-explicit", "A"];
  for (const arm of order) samples.push(await measure(arm, round));
}

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)];
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
const stats = {};
for (const arm of Object.keys(arms)) {
  const rows = samples.filter((row) => row.arm === arm && row.elapsedMs !== undefined);
  stats[arm] = {
    n: rows.length,
    p50: median(rows.map((row) => row.elapsedMs)),
    p95: p95(rows.map((row) => row.elapsedMs)),
    rssMedianKb: median(rows.map((row) => row.rssKb).filter((value) => value !== undefined)),
    toolNames: [...new Set(rows.map((row) => JSON.stringify(row.toolNames)))],
    toolBytes: [...new Set(rows.map((row) => row.toolBytes))],
    maxProcesses: Math.max(...rows.map((row) => row.processCount ?? 0)),
  };
}
const checks = [
  {
    name: "B startup p95 vs A",
    actual: stats.B.p95 - stats.A.p95,
    limit: Math.max(10, stats.A.p95 * 0.05),
  },
  {
    name: "C startup p95 vs A-explicit",
    actual: stats.C.p95 - stats["A-explicit"].p95,
    limit: Math.max(20, stats["A-explicit"].p95 * 0.1),
  },
  {
    name: "B RSS median vs A",
    actual: stats.B.rssMedianKb - stats.A.rssMedianKb,
    limit: 2 * 1024,
  },
  {
    name: "C RSS median vs A-explicit",
    actual: stats.C.rssMedianKb - stats["A-explicit"].rssMedianKb,
    limit: 3 * 1024,
  },
];
const expectedTools = { A: "[]", "A-explicit": '["lsp"]', B: "[]", C: '["lsp"]' };
const complete =
  Object.entries(stats).every(([arm, value]) => value.n === 30 && value.toolNames.length === 1 && value.toolNames[0] === expectedTools[arm]);
const report = {
  capturedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  samples,
  stats,
  checks,
  complete,
  processCheck: stats.C.maxProcesses === 0,
  pass: checks.every((check) => check.actual <= check.limit) && complete,
};
await writeFile(join(evidence, "perf.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ stats, checks, complete, pass: report.pass }, null, 2));
await rm(workspace, { recursive: true, force: true });
if (!report.pass || !report.processCheck) process.exit(1);
