#!/usr/bin/env node
/**
 * G0 探针：对真实语言服务器执行 initialize -> initialized -> shutdown -> exit。
 * 仅用于验收取证，不属于生产代码。
 */
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const separator = argv.indexOf("--");
const command = separator === -1 ? argv[0] : argv[0];
const args = separator === -1 ? argv.slice(1) : argv.slice(1, separator);
const cwd = separator === -1 ? process.cwd() : argv[separator + 1] ?? process.cwd();

if (!command) {
  console.error("usage: handshake.mjs <command> [args...] -- [cwd]");
  process.exit(2);
}

const child = spawn(command, args, {
  cwd,
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});

let buffer = Buffer.alloc(0);
let stderr = "";
let nextId = 1;
const pending = new Map();

child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr = (stderr + chunk).slice(-8192);
});

child.stdout.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drain();
});

function write(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  child.stdin.write(body);
}

function request(method, params) {
  const id = nextId++;
  const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject, method }));
  write({ jsonrpc: "2.0", id, method, params });
  return promise;
}

function notify(method, params) {
  write({ jsonrpc: "2.0", method, params });
}

function drain() {
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString("ascii");
    const match = /(?:^|\r\n)Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      console.error("malformed header:", header);
      process.exit(3);
    }
    const length = Number(match[1]);
    const start = headerEnd + 4;
    if (buffer.length < start + length) return;
    const body = buffer.subarray(start, start + length).toString("utf8");
    buffer = buffer.subarray(start + length);
    const message = JSON.parse(body);
    if (typeof message.id === "number" && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      entry.resolve(message);
    }
  }
}

const timeout = setTimeout(() => {
  console.error(JSON.stringify({ status: "timeout", stderr: stderr.slice(-2000) }));
  child.kill("SIGKILL");
  process.exit(4);
}, Number(process.env.G0_TIMEOUT_MS ?? 60_000));

try {
  const startedAt = Date.now();
  const init = await request("initialize", {
    processId: process.pid,
    clientInfo: { name: "pi-lsp-g0", version: "0.0.0" },
    rootUri: pathToFileURL(cwd).href,
    workspaceFolders: [{ uri: pathToFileURL(cwd).href, name: "g0" }],
    capabilities: {
      textDocument: {
        synchronization: { dynamicRegistration: false },
        hover: { contentFormat: ["plaintext", "markdown"] },
        definition: {},
        typeDefinition: {},
        implementation: {},
        references: {},
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        publishDiagnostics: { relatedInformation: false, versionSupport: true },
      },
      workspace: { workspaceFolders: true, symbol: {}, configuration: true },
    },
  });
  const elapsedMs = Date.now() - startedAt;
  notify("initialized", {});
  const caps = init.result?.capabilities ?? {};
  const summary = {
    status: "ok",
    command: [command, ...args].join(" "),
    cwd,
    elapsedMs,
    serverInfo: init.result?.serverInfo ?? null,
    capabilities: {
      textDocumentSync: caps.textDocumentSync ?? null,
      hover: caps.hoverProvider ?? false,
      definition: caps.definitionProvider ?? false,
      typeDefinition: caps.typeDefinitionProvider ?? false,
      implementation: caps.implementationProvider ?? false,
      references: caps.referencesProvider ?? false,
      documentSymbol: caps.documentSymbolProvider ?? false,
      workspaceSymbol: caps.workspaceSymbolProvider ?? false,
      diagnosticProvider: caps.diagnosticProvider ?? null,
      workspaceFolders: caps.workspace?.workspaceFolders ?? null,
    },
    stderrTail: stderr.slice(-500),
  };
  try {
    await Promise.race([
      request("shutdown", null),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    notify("exit", null);
  } catch {
    // shutdown 失败不影响 initialize 证据
  }
  child.kill("SIGTERM");
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(JSON.stringify({ status: "error", error: String(error), stderr: stderr.slice(-3000) }, null, 2));
  child.kill("SIGKILL");
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
}
