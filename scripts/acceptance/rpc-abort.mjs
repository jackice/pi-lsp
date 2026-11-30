#!/usr/bin/env node
/** RPC abort while a slow lsp query is in flight. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const cliPath = `${process.env.HOME}/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`;
const client = new RpcClient({
  cwd: "/tmp/pi-lsp-delay",
  cliPath,
  args: ["--agent-dir", "/tmp/pi-lsp-rpc-abort", "--lsp", "--tools", "lsp", "--session-dir", "/tmp/pi-lsp-rpc-abort-sessions"],
});
const events = [];
let aborted = false;
let abortError;
let abortResolvedAt;
let settle;
client.onEvent((event) => {
  events.push(event);
  if (event.type === "agent_settled") settle?.();
  if (event.type === "tool_execution_start" && event.toolName === "lsp" && !aborted) {
    aborted = true;
    const requestedAt = Date.now();
    client.abort().then(() => { abortResolvedAt = Date.now(); }).catch((error) => { abortError = String(error); });
    events.push({ type: "test_abort_request", requestedAt });
  }
});
const { promise, resolve } = Promise.withResolvers();
settle = resolve;
const timer = setTimeout(resolve, 20_000);
await client.start();
const disposition = await client.prompt("Use the lsp tool with action=definition, file=main.ts, line=1, column=7. Reply DONE.");
await promise;
clearTimeout(timer);
const state = await client.getState();
const lspEvents = events.filter((event) => event.type.startsWith("tool_execution") || event.type === "agent_end" || event.type === "agent_settled");
await client.stop();
const report = {
  capturedAt: new Date().toISOString(),
  disposition,
  abortedDuringLsp: aborted,
  abortError: abortError ?? null,
  abortResolvedAt,
  isStreamingAfter: state.isStreaming,
  settled: events.some((event) => event.type === "agent_settled"),
  lspEvents: lspEvents.map((event) => ({
    type: event.type,
    toolName: event.toolName,
    isError: event.isError,
    text: Array.isArray(event.result?.content)
      ? event.result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").slice(0, 200)
      : undefined,
  })),
};
await mkdir(join(process.cwd(), "docs/acceptance/RPC"), { recursive: true });
await writeFile(join(process.cwd(), "docs/acceptance/RPC/abort.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
