#!/usr/bin/env node
/** U07 full Pi TUI cold-start pairing: UI package absent vs present. */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const repo = process.cwd();
const agents = {
  off: "/tmp/pi-lsp-u07-off",
  on: "/tmp/pi-lsp-u07-on",
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmux = (args) => execFileSync("tmux", args, { encoding: "utf8" }).trim();

async function run(arm, index) {
  const name = `u07-${arm}-${index}`;
  const started = Date.now();
  try { tmux(["kill-session", "-t", name]); } catch { /* not running */ }
  tmux([
    "new-session", "-d", "-s", name, "-x", "120", "-y", "40",
    `env HOME=${process.env.HOME} PATH=${process.env.PATH} TERM=xterm-256color pi --offline --agent-dir ${agents[arm]} --no-session -nc --tui-mode regular`,
  ]);
  await sleep(400);
  tmux(["send-keys", "-t", name, "Space", "BSpace"]);
  let ready = false;
  for (let tick = 0; tick < 150; tick += 1) {
    await sleep(100);
    try {
      const screen = tmux(["capture-pane", "-p", "-t", name]);
      if (screen.includes("gpt-6-luna") && !screen.includes("Startup is still in progress")) {
        ready = true;
        break;
      }
    } catch {
      break;
    }
  }
  let rssKiB = 0;
  try {
    const pid = tmux(["list-panes", "-t", name, "-F", "#{pane_pid}"]);
    rssKiB = Number(execFileSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" }).trim());
  } catch {
    // pane already gone
  }
  const elapsed = Date.now() - started;
  try { tmux(["kill-session", "-t", name]); } catch { /* gone */ }
  return { arm, ready, elapsed, rssKiB };
}

const rows = [];
for (let round = 0; round < 20; round += 1) {
  const order = round % 2 === 0 ? ["off", "on"] : ["on", "off"];
  for (const arm of order) rows.push(await run(arm, round));
}
const stats = (arm) => {
  const list = rows.filter((row) => row.arm === arm);
  const times = list.map((row) => row.elapsed).sort((a, b) => a - b);
  const rss = list.map((row) => row.rssKiB).sort((a, b) => a - b);
  const p = (values, q) => values[Math.min(values.length - 1, Math.floor(values.length * q))];
  return {
    runs: list.length,
    ready: list.filter((row) => row.ready).length,
    medianMs: p(times, 0.5),
    p95Ms: p(times, 0.95),
    maxMs: times.at(-1),
    medianRssMiB: Number(((p(rss, 0.5) ?? 0) / 1024).toFixed(2)),
  };
};
const off = stats("off");
const on = stats("on");
const report = {
  capturedAt: new Date().toISOString(),
  platform: `${process.platform}/${process.arch}`,
  note: "Full Pi TUI cold start in tmux; a harmless Space/Backspace is sent to trigger the first render.",
  off,
  on,
  incremental: { p95Ms: on.p95Ms - off.p95Ms, rssMiB: Number((on.medianRssMiB - off.medianRssMiB).toFixed(2)) },
  targets: { startupP95Ms: 50, rssMiB: 10 },
};
await mkdir(join(repo, "docs/acceptance/U"), { recursive: true });
await writeFile(join(repo, "docs/acceptance/U/u07-tui-startup.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
