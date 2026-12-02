#!/usr/bin/env node
/** RPC 验收：仅靠 lsp.json enabled=true，不传 --lsp。 */
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const cliPath =
  process.env.PI_CLI ?? `${process.env.HOME}/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`;
const runDir = await mkdtemp(join(tmpdir(), "pi-lsp-rpc-"));
const root = await realpath(runDir);
const agentDir = join(root, "agent");
const workspace = join(root, "workspace");
await mkdir(join(workspace, "src"), { recursive: true });
await mkdir(agentDir, { recursive: true });
await writeFile(join(workspace, "src/main.ts"), "const value = 1;\n");
await writeFile(join(agentDir, "lsp.json"), JSON.stringify({ enabled: true }));
const client = new RpcClient({
  cwd: workspace,
  cliPath,
  args: [
    "--agent-dir",
    agentDir,
    "--tools",
    "lsp",
    "--session-dir",
    join(root, "sessions"),
    "--no-extensions",
    "-e",
    join(import.meta.dirname, "../../test/pi/fake-provider.mjs"),
    "-e",
    join(import.meta.dirname, "../../dist/index.js"),
    "--provider",
    "faux",
    "--model",
    "faux-1",
    "--approve",
    "--no-builtin-tools",
  ],
});
const events = [];
let settle;
client.onEvent((event) => {
  events.push(event);
  if (event.type === "agent_settled") settle?.();
});
async function waitSettled(timeoutMs = 90_000) {
  const { promise, resolve } = Promise.withResolvers();
  settle = resolve;
  const timer = setTimeout(resolve, timeoutMs);
  await promise;
  clearTimeout(timer);
  settle = undefined;
}
await client.start();
const rounds = Number(process.env.PI_LSP_RPC_ROUNDS ?? "1");
const steps = [];
async function promptRound(round) {
  const mark = events.length;
  const disposition = await client.prompt("Use the lsp tool with action=status once, then reply DONE.");
  if (disposition === "started") await waitSettled();
  const slice = events.slice(mark);
  steps.push({
    round,
    disposition,
    tools: slice.filter((event) => event.type === "tool_execution_start").map((event) => event.toolName),
    errors: slice
      .filter((event) => event.type === "message_end" && event.message?.role === "toolResult")
      .filter((event) => event.message.isError === true).length,
  });
}
await promptRound(0);
for (let round = 1; round < rounds; round += 1) {
  await client.newSession();
  await promptRound(round);
}
await client.stop();
const toolCalls = events.filter((event) => event.type === "tool_execution_start").map((event) => event.toolName);
const results = events
  .filter((event) => event.type === "message_end" && event.message?.role === "toolResult")
  .map((event) => ({ toolName: event.message.toolName, isError: event.message.isError }));
const report = {
  capturedAt: new Date().toISOString(),
  args: ["--agent-dir", agentDir, "--tools", "lsp"],
  rounds,
  steps,
  eventTypes: [...new Set(events.map((event) => event.type))],
  toolCalls,
  results,
  ok:
    toolCalls.includes("lsp") &&
    results.every((result) => result.isError !== true) &&
    steps.every((step) => step.tools.includes("lsp") && step.errors === 0),
};
await writeFile(join(process.env.PI_ACTIVATION_EVIDENCE_DIR ?? root, "rpc.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
if (!report.ok) process.exit(1);
