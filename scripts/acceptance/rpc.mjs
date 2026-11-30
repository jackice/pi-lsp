#!/usr/bin/env node
/** RPC-mode acceptance: tool call, /new owner replacement, abort. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const agentDir = process.env.PI_LSP_RPC_AGENT ?? "/tmp/pi-lsp-013";
const cwd = process.env.PI_LSP_RPC_CWD ?? "/tmp/pi-lsp-project";
const cliPath = process.env.PI_CLI ?? `${process.env.HOME}/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`;
const client = new RpcClient({
  cwd,
  cliPath,
  args: ["--agent-dir", agentDir, "--lsp", "--tools", "lsp", "--session-dir", "/tmp/pi-lsp-rpc-sessions"],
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
const report = { capturedAt: new Date().toISOString(), steps: [] };

async function promptStep(name, prompt) {
  const start = events.length;
  const disposition = await client.prompt(prompt);
  if (disposition === "started") await waitSettled();
  const slice = events.slice(start);
  report.steps.push({
    name,
    disposition,
    toolCalls: slice
      .filter((event) => event.type === "tool_execution_start")
      .map((event) => event.toolName),
    settled: slice.some((event) => event.type === "agent_settled"),
    assistantText: slice
      .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
      .map((event) => (Array.isArray(event.message.content)
        ? event.message.content.filter((part) => part.type === "text").map((part) => part.text).join("")
        : ""))
      .join("\n")
      .slice(0, 300),
  });
}

await promptStep("initial", "Use the lsp tool with action=status once, then reply DONE.");
for (const round of [1, 2]) {
  const result = await client.newSession();
  report.steps.push({ name: `newSession-${round}`, cancelled: result.cancelled });
  await promptStep(`enable-${round}`, "/lsp on");
  await promptStep(`after-new-${round}`, "Use the lsp tool with action=status once, then reply DONE.");
}

await client.stop();
report.exit = { stderr: client.getStderr().slice(-500) };
await mkdir(join(process.cwd(), "docs/acceptance/RPC"), { recursive: true });
await writeFile(join(process.cwd(), "docs/acceptance/RPC/rpc.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
