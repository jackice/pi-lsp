#!/usr/bin/env node
/** U06: renderer heap retention for 1000 cards, 1000 updates, repeated renders. */
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { LspView } from "@jackice/pi-ui/views/lsp";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const theme = { fg: (_tone, text) => text, bold: (text) => text };
const model = (index) => ({
  kind: "locations",
  title: "lsp references",
  action: "references",
  toolStatus: "success",
  locations: Array.from({ length: 20 }, (_, row) => ({
    path: `src/very/long/path/file-${index}-${row}.ts`,
    line: row + 1,
    column: row + 2,
  })),
  truncation: { truncated: true, shown: 20, unknownTotal: true },
});
const malicious = {
  kind: "hover",
  title: "lsp hover",
  action: "hover",
  toolStatus: "success",
  text: "x".repeat(80_000) + "\u001B[31mred\u001B]0;title\u0007\u202Eevil",
};

if (typeof global.gc !== "function") throw new Error("run with node --expose-gc");
const heap = () => {
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed;
};

const rounds = [];
const base = heap();
for (let round = 0; round < 10; round += 1) {
  for (let index = 0; index < 100; index += 1) {
    const view = new LspView(theme, { model: model(round * 100 + index) });
    view.render(80);
    view.render(120);
  }
  rounds.push(heap());
}

const updateView = new LspView(theme, { model: model(0) });
const beforeUpdates = heap();
for (let index = 0; index < 1_000; index += 1) {
  updateView.setProps({ model: model(index % 100) });
  updateView.render(index % 2 === 0 ? 80 : 120);
}
const afterUpdates = heap();

const repeated = new LspView(theme, { model: model(0) });
const beforeRepeated = heap();
for (let index = 0; index < 1_000; index += 1) repeated.render(80);
const afterRepeated = heap();

const hostile = new LspView(theme, { model: malicious });
const hostileLines = hostile.render(80);
const afterHostile = heap();

const firstStable = rounds[1];
const maxDeltaMiB = Math.max(...rounds.slice(1).map((value) => (value - firstStable) / 1024 / 1024));
const report = {
  capturedAt: new Date().toISOString(),
  platform: `${process.platform}/${process.arch}`,
  node: process.version,
  baseHeapMiB: Number((base / 1024 / 1024).toFixed(2)),
  roundsMiB: rounds.map((value) => Number((value / 1024 / 1024).toFixed(2))),
  maxDeltaFromFirstStableMiB: Number(maxDeltaMiB.toFixed(2)),
  updates: { deltaMiB: Number(((afterUpdates - beforeUpdates) / 1024 / 1024).toFixed(2)) },
  repeatedRenders: { deltaMiB: Number(((afterRepeated - beforeRepeated) / 1024 / 1024).toFixed(2)) },
  hostile: { lines: hostileLines.length, deltaMiB: Number(((afterHostile - afterRepeated) / 1024 / 1024).toFixed(2)) },
  criterion: "last rounds must not grow monotonically; max delta from first stable round <= 5 MiB",
};
await mkdir(join(repo, "docs/acceptance/U"), { recursive: true });
await writeFile(join(repo, "docs/acceptance/U/u06-heap.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
