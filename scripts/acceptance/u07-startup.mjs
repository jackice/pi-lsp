#!/usr/bin/env node
/** U07 proxy: cold extension load ± UI view, plus warm preview render latency. */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { LspView } from "@jackice/pi-ui/views/lsp";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extension = join(repo, "dist/index.js");
const theme = { fg: (_tone, text) => text, bold: (text) => text };
const model = {
  kind: "locations",
  title: "lsp definition",
  action: "definition",
  toolStatus: "success",
  locations: [{ path: "src/main.ts", line: 1, column: 7 }],
};

function childCode(useUi) {
  return `
    const started = performance.now();
    await import(${JSON.stringify(extension)});
    ${useUi ? `const { LspView } = await import("@jackice/pi-ui/views/lsp");
    const theme = { fg: (_tone, text) => text, bold: (text) => text };
    const view = new LspView(theme, ${JSON.stringify({ model })});
    view.render(80);
    view.render(120);` : ""}
    const elapsed = performance.now() - started;
    process.stdout.write(JSON.stringify({ elapsed, maxRSS: process.resourceUsage().maxRSS }));
  `;
}

function run(useUi) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["--input-type=module", "-e", childCode(useUi)], {
      cwd: repo,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("close", (code) => {
      const wall = Date.now() - started;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve({ ok: code === 0, wall, ...parsed });
      } catch {
        resolve({ ok: false, wall });
      }
    });
  });
}

const off = [];
const on = [];
for (let round = 0; round < 20; round += 1) {
  const order = round % 2 === 0 ? ["off", "on"] : ["on", "off"];
  for (const arm of order) {
    const result = await run(arm === "on");
    (arm === "on" ? on : off).push(result);
  }
}

const stats = (rows) => {
  const sorted = rows.map((row) => row.elapsed).sort((a, b) => a - b);
  const p = (value) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * value))];
  return {
    runs: rows.length,
    failures: rows.filter((row) => !row.ok).length,
    medianMs: Number((p(0.5) ?? 0).toFixed(2)),
    p95Ms: Number((p(0.95) ?? 0).toFixed(2)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(2)),
    medianMaxRSSMiB: Number(((rows.map((row) => row.maxRSS).sort((a, b) => a - b)[9] ?? 0) / 1024).toFixed(2)),
  };
};

const a = stats(off);
const b = stats(on);
const warm = [];
const widths = [80, 120];
for (let index = 0; index < 1_000; index += 1) {
  const view = new LspView(theme, { model });
  const started = performance.now();
  view.render(widths[index % 2]);
  warm.push(performance.now() - started);
}
warm.sort((x, y) => x - y);
const report = {
  capturedAt: new Date().toISOString(),
  platform: `${process.platform}/${process.arch}`,
  node: process.version,
  note: "Extension cold-load + one UI view render proxy, not full Pi TUI startup.",
  off: a,
  on: b,
  incremental: {
    p95Ms: Number((b.p95Ms - a.p95Ms).toFixed(2)),
    rssMiB: Number((b.medianMaxRSSMiB - a.medianMaxRSSMiB).toFixed(2)),
  },
  warmRender: {
    runs: warm.length,
    p95Ms: Number((warm[Math.floor(warm.length * 0.95)] ?? 0).toFixed(3)),
    maxMs: Number((warm.at(-1) ?? 0).toFixed(3)),
  },
  targets: { startupP95Ms: 50, rssMiB: 10, warmP95Ms: 2 },
};
await mkdir(join(repo, "docs/acceptance/U"), { recursive: true });
await writeFile(join(repo, "docs/acceptance/U/u07-startup.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
