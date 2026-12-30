/**
 * 最小真实 LSP 服务器，供 manager/protocol 测试使用。
 * 环境变量：
 * - FAKE_INIT_DELAY_MS：initialize 前延迟
 * - FAKE_INIT_ERROR：返回 initialize 错误
 * - FAKE_CRASH：initialize 时直接退出
 * - FAKE_CHILD：启动后派生一个 sleep 后代，用于进程组测试
 * - FAKE_CAPS：JSON 覆盖 capabilities
 */
import { spawn } from "node:child_process";

let buffer = Buffer.alloc(0);
let initialized = false;

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drain();
});

process.stdin.on("end", () => process.exit(0));

function write(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function drain() {
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString("ascii");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (match === null) process.exit(3);
    const length = Number(match[1]);
    const start = headerEnd + 4;
    if (buffer.length < start + length) return;
    const body = buffer.subarray(start, start + length).toString("utf8");
    buffer = buffer.subarray(start + length);
    handle(JSON.parse(body));
  }
}

function handle(message) {
  if (message.method === "initialize") {
    if (process.env.FAKE_CRASH === "1") process.exit(7);
    const respond = () => {
      if (process.env.FAKE_INIT_ERROR === "1") {
        write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: process.env.FAKE_INIT_ERROR_MESSAGE ?? "fake init failure" },
        });
        return;
      }
      const base = {
        textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
        hoverProvider: true,
        definitionProvider: true,
        typeDefinitionProvider: true,
        implementationProvider: true,
        referencesProvider: true,
        documentSymbolProvider: true,
        workspaceSymbolProvider: true,
        workspace: { workspaceFolders: { supported: true } },
      };
      const override = process.env.FAKE_CAPS === undefined ? {} : JSON.parse(process.env.FAKE_CAPS);
      write({
        jsonrpc: "2.0",
        id: message.id,
        result: { capabilities: { ...base, ...override }, serverInfo: { name: "fake-lsp", version: "1.0.0" } },
      });
    };
    const delayMs = Number(process.env.FAKE_INIT_DELAY_MS ?? 0);
    if (delayMs > 0) setTimeout(respond, delayMs);
    else respond();
    return;
  }
  if (message.method === "initialized") {
    initialized = true;
    if (process.env.FAKE_CHILD === "1") {
      const child = spawn("/bin/sh", ["-c", "sleep 30"], { stdio: "ignore" });
      child.unref();
    }
    return;
  }
  if (message.method === "shutdown") {
    write({ jsonrpc: "2.0", id: message.id, result: null });
    return;
  }
  if (message.method === "exit") {
    process.exit(0);
  }
  if (message.method === "textDocument/didOpen") {
    if (process.env.FAKE_PUSH !== undefined) {
      const document = message.params.textDocument;
      write({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: document.uri,
          version: document.version,
          diagnostics: JSON.parse(process.env.FAKE_PUSH),
        },
      });
    }
    return;
  }
  if (message.method === "textDocument/didChange") {
    if (process.env.FAKE_PUSH !== undefined) {
      const document = message.params.textDocument;
      write({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: document.uri,
          version: document.version,
          diagnostics: JSON.parse(process.env.FAKE_PUSH),
        },
      });
    }
    return;
  }
  if (message.method === "textDocument/publishDiagnostics") return;
  if (message.id !== undefined) {
    const envResult = (key) => (process.env[key] === undefined ? undefined : JSON.parse(process.env[key]));
    if (message.method === "textDocument/definition") {
      if (process.env.FAKE_ERROR !== undefined) {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: process.env.FAKE_ERROR } });
        return;
      }
      const result = envResult("FAKE_DEFINITION") ?? [];
      const delayMs = Number(process.env.FAKE_REQUEST_DELAY_MS ?? 0);
      if (delayMs > 0) setTimeout(() => write({ jsonrpc: "2.0", id: message.id, result }), delayMs);
      else write({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.method === "textDocument/typeDefinition" || message.method === "textDocument/implementation") {
      const result = envResult("FAKE_DEFINITION") ?? [];
      const delayMs = Number(process.env.FAKE_REQUEST_DELAY_MS ?? 0);
      if (delayMs > 0) setTimeout(() => write({ jsonrpc: "2.0", id: message.id, result }), delayMs);
      else write({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.method === "textDocument/references") {
      const count = Number(process.env.FAKE_REFERENCE_COUNT ?? 0);
      if (count > 0) {
        const uri = message.params.textDocument.uri;
        const result = Array.from({ length: count }, (_, index) => ({
          uri,
          range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
        }));
        write({ jsonrpc: "2.0", id: message.id, result });
        return;
      }
      write({ jsonrpc: "2.0", id: message.id, result: envResult("FAKE_REFERENCES") ?? [] });
      return;
    }
    if (message.method === "textDocument/hover") {
      write({ jsonrpc: "2.0", id: message.id, result: envResult("FAKE_HOVER") ?? null });
      return;
    }
    if (message.method === "textDocument/documentSymbol") {
      write({ jsonrpc: "2.0", id: message.id, result: envResult("FAKE_SYMBOLS") ?? [] });
      return;
    }
    if (message.method === "workspace/symbol") {
      write({ jsonrpc: "2.0", id: message.id, result: envResult("FAKE_WORKSPACE_SYMBOLS") ?? [] });
      return;
    }
    if (message.method === "textDocument/diagnostic") {
      const resultId = process.env.FAKE_RESULT_ID;
      let result;
      if (resultId !== undefined && message.params.previousResultId === resultId) {
        result = { kind: "unchanged", resultId };
      } else {
        result = { kind: "full", items: envResult("FAKE_DIAGNOSTICS") ?? [], resultId };
      }
      const delayMs = Number(process.env.FAKE_REQUEST_DELAY_MS ?? 0);
      if (delayMs > 0) setTimeout(() => write({ jsonrpc: "2.0", id: message.id, result }), delayMs);
      else write({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.method === "test/crash") {
      process.exit(7);
    }
    if (message.method === "test/echo") {
      write({ jsonrpc: "2.0", id: message.id, result: message.params });
      return;
    }
    write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  }
  void initialized;
}
