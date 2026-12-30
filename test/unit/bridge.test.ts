import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createLspExtension } from "../../src/pi/bridge.js";

interface MockHost {
  pi: ExtensionAPI;
  tools: Map<string, ToolDefinition>;
  commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>;
  handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown>>>;
  active: string[];
  flags: Map<string, boolean | string>;
  notify: Mock;
  setActiveCalls: string[][];
}

function mockHost(options: { commands?: Array<{ name: string; sourceInfo: { source: string; path: string } }> } = {}): MockHost {
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown>>>();
  const active: string[] = [];
  const flags = new Map<string, boolean | string>();
  const notify = vi.fn();
  const setActiveCalls: string[][] = [];
  const pi = {
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
      commands.set(name, command.handler),
    registerFlag: (name: string, options: { default?: boolean | string }) => flags.set(name, options.default ?? false),
    getFlag: (name: string) => flags.get(name),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active.splice(0, active.length, ...names);
      setActiveCalls.push([...names]);
    },
    getCommands: () =>
      (options.commands ?? []).map((command) => ({
        ...command,
        source: "extension",
        description: "",
      })),
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, handlers, active, flags, notify, setActiveCalls };
}

function context(cwd: string, trusted = true): ExtensionContext {
  const notify = vi.fn();
  return {
    cwd,
    ui: { notify } as unknown as ExtensionContext["ui"],
    isProjectTrusted: () => trusted,
  } as unknown as ExtensionContext;
}

const fakeServer = fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url));
const temporary: string[] = [];

async function workspace(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), "pi-lsp-bridge-"));
  const root = await realpath(created);
  temporary.push(created);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "tsconfig.json"), "{}");
  await writeFile(join(root, "src", "main.ts"), "const value = 1;\n");
  return root;
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function emit(host: MockHost, event: string, payload: unknown, ctx: ExtensionContext): Promise<void> {
  for (const handler of host.handlers.get(event) ?? []) await handler(payload, ctx);
}

describe("Pi bridge", () => {
  it("registers an inactive lsp tool and hides its declaration when disabled", async () => {
    const host = mockHost();
    createLspExtension({ agentDir: "/tmp/none", enabled: false })(host.pi);
    const tool = host.tools.get("lsp");
    expect(tool?.defaultActive).toBe(false);
    expect(tool?.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["lsp"] });
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, context("/tmp"));
    expect(host.flags.get("lsp")).toBe(false);
    expect(host.active).toEqual([]);
  });

  it("tells the model which actions need a file and that servers start lazily", () => {
    const host = mockHost();
    createLspExtension({ agentDir: "/tmp/none", enabled: false })(host.pi);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    expect(tool.description).toContain("first query with a file");
    const parameters = tool.parameters as { properties?: Record<string, { description?: string }> };
    const file = parameters.properties?.file?.description ?? "";
    expect(file).toContain(
      "Required for definition, type_definition, implementation, references, hover, document_symbols, workspace_symbols, diagnostics, and reload;",
    );
    expect(file).toContain("optional for status and page");
  });

  it("honors --lsp from argv when getFlag is not populated yet", async () => {
    const host = mockHost();
    createLspExtension({ agentDir: "/tmp/none" })(host.pi);
    process.argv.push("--lsp");
    try {
      await emit(host, "session_start", { type: "session_start", reason: "startup" }, context("/tmp"));
    } finally {
      process.argv.pop();
    }
    expect(host.active).toContain("lsp");
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, context("/tmp"));
  });

  it("enables only on explicit flag and removes its own tool on off", async () => {
    const host = mockHost();
    createLspExtension({ agentDir: "/tmp/none" })(host.pi);
    host.flags.set("lsp", true);
    const ctx = context("/tmp");
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(host.active).toContain("lsp");
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("off", ctx);
    expect(host.active).not.toContain("lsp");
    await toggle("on", ctx);
    expect(host.active).toContain("lsp");
    await toggle("on", ctx);
    expect(host.active.filter((name) => name === "lsp")).toHaveLength(1);
  });

  it("does not auto-enable on reload or new sessions", async () => {
    const host = mockHost();
    createLspExtension({ agentDir: "/tmp/none" })(host.pi);
    host.flags.set("lsp", true);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, context("/tmp"));
    expect(host.active).toContain("lsp");
    await emit(host, "session_start", { type: "session_start", reason: "reload" }, context("/tmp"));
    expect(host.active).not.toContain("lsp");
  });

  it("refuses to enable when the local Plan Mode extension is present", async () => {
    const host = mockHost({
      commands: [{ name: "plan", sourceInfo: { source: "extension", path: "/home/.pi/agent/extensions/plan-mode/index.ts" } }],
    });
    createLspExtension({ agentDir: "/tmp/none" })(host.pi);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    const ctx = context("/tmp");
    await toggle("on", ctx);
    expect(host.active).not.toContain("lsp");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Plan Mode"), "warning");
  });

  it("rejects tool execution while disabled", async () => {
    const host = mockHost();
    createLspExtension({ agentDir: "/tmp/none" })(host.pi);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    const toolContext = context("/tmp") as unknown as ExtensionToolContext;
    const result = await tool.execute("id", { action: "status" }, undefined, undefined, toolContext);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("disabled") });
  });

  it("executes a real query after enable and returns bounded details", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "lsp.json"),
      JSON.stringify({
        servers: {
          typescript: {
            command: [process.execPath, fakeServer],
            env: {
              FAKE_DEFINITION: JSON.stringify([
                {
                  uri: `file://${join(root, "src", "main.ts")}`,
                  range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
                },
              ]),
            },
          },
        },
      }),
    );
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("on", ctx);
    expect(host.active).toContain("lsp");
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    const toolContext = context(root) as unknown as ExtensionToolContext;
    const updates: Array<{ details: unknown }> = [];
    const result = await tool.execute(
      "id",
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      undefined,
      (partial) => updates.push(partial),
      toolContext,
    );
    expect(updates[0]?.details).toMatchObject({ kind: "pi-lsp", status: "pending", action: "definition" });
    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({ type: "text", text: "src/main.ts:1:7" });
    expect(result.details).toMatchObject({ kind: "pi-lsp", version: 1, action: "definition" });
    const details = result.details as { truncation?: unknown };
    expect(Buffer.byteLength(JSON.stringify(details), "utf8")).toBeLessThanOrEqual(12 * 1024);
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("appends bounded diagnostics while preserving structured tool results", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "lsp.json"),
      JSON.stringify({
        servers: {
          typescript: {
            command: [process.execPath, fakeServer],
            env: {
              FAKE_PUSH: JSON.stringify([
                {
                  range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
                  severity: 1,
                  source: "fake",
                  message: "bad value",
                },
              ]),
            },
          },
        },
      }),
    );
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("on", ctx);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    await tool.execute("id", { action: "status" }, undefined, undefined, context(root) as unknown as ExtensionToolContext);
    await tool.execute(
      "id-query",
      { action: "document_symbols", file: "src/main.ts" },
      undefined,
      undefined,
      context(root) as unknown as ExtensionToolContext,
    );
    const handler = host.handlers.get("tool_result")?.[0];
    if (handler === undefined) throw new Error("missing tool_result handler");
    const result = await handler(
      {
        type: "tool_result",
        toolName: "hashline",
        toolCallId: "call-1",
        input: {},
        content: [{ type: "text", text: "edit applied" }],
        structuredContent: { keep: true },
        isError: false,
        details: {
          version: 1,
          status: "success",
          files: [{ path: "src/main.ts", operation: "update", status: "success" }],
        },
      },
      ctx,
    );
    expect(result).toMatchObject({
      structuredContent: { keep: true },
      content: [
        { type: "text", text: "edit applied" },
        { type: "text", text: expect.stringContaining("LSP diagnostics") },
      ],
    });
    const text = (result as { content: Array<{ text?: string }> }).content[1]?.text ?? "";
    expect(text).toContain("current 1 error");
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("delivers batch cancellation to in-flight diagnostics queries", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "lsp.json"),
      JSON.stringify({
        servers: {
          typescript: {
            command: [process.execPath, fakeServer],
            env: {
              FAKE_CAPS: JSON.stringify({ diagnosticProvider: {} }),
              FAKE_REQUEST_DELAY_MS: "5000",
            },
          },
        },
      }),
    );
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("on", ctx);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    await tool.execute(
      "id-query",
      { action: "document_symbols", file: "src/main.ts" },
      undefined,
      undefined,
      context(root) as unknown as ExtensionToolContext,
    );
    const handler = host.handlers.get("tool_result")?.[0];
    if (handler === undefined) throw new Error("missing tool_result handler");
    await handler(
      {
        type: "tool_result",
        toolName: "hashline",
        toolCallId: "call-1",
        input: {},
        content: [{ type: "text", text: "edit applied" }],
        structuredContent: { keep: true },
        isError: false,
        details: {
          version: 1,
          status: "success",
          files: [{ path: "src/main.ts", operation: "update", status: "success" }],
        },
      },
      ctx,
    );
    await vi.waitFor(
      async () => {
        const status = await tool.execute(
          "id-status",
          { action: "status" },
          undefined,
          undefined,
          context(root) as unknown as ExtensionToolContext,
        );
        const first = status.content[0];
        const text = first !== undefined && "text" in first && typeof first.text === "string" ? first.text : "";
        expect(text).toContain("leases=0");
      },
      { timeout: 1_500, interval: 50 },
    );
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("surfaces cursor and truncation to the model", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    const uri = `file://${join(root, "src", "main.ts")}`;
    await writeFile(
      join(agentDir, "lsp.json"),
      JSON.stringify({
        servers: {
          typescript: {
            command: [process.execPath, fakeServer],
            env: {
              FAKE_REFERENCES: JSON.stringify([
                { uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
                { uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } } },
              ]),
            },
          },
        },
      }),
    );
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("on", ctx);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    const result = await tool.execute(
      "id",
      { action: "references", file: "src/main.ts", line: 1, column: 7, limit: 1 },
      undefined,
      undefined,
      context(root) as unknown as ExtensionToolContext,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("status: partial");
    expect(text).toContain("truncated: true");
    expect(text).toContain("cursor:");
    expect(text).toContain("action=page");
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("cancels when the host context signal aborts", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "lsp.json"),
      JSON.stringify({
        servers: {
          typescript: {
            command: [process.execPath, fakeServer],
            env: {
              FAKE_DEFINITION: JSON.stringify([]),
              FAKE_REQUEST_DELAY_MS: "3000",
            },
          },
        },
      }),
    );
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("on", ctx);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    const controller = new AbortController();
    const toolContext = { ...(ctx as object), signal: controller.signal } as unknown as ExtensionToolContext;
    const result = await tool.execute(
      "id",
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      undefined,
      () => controller.abort(),
      toolContext,
    );
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("cancel") });
    expect(result.details).toMatchObject({ status: "cancelled" });
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("bounds oversized server error messages", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "lsp.json"),
      JSON.stringify({
        servers: {
          typescript: {
            command: [process.execPath, fakeServer],
            env: { FAKE_ERROR: "\u001B[31m" + "x".repeat(40_000) },
          },
        },
      }),
    );
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("on", ctx);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    const result = await tool.execute(
      "id",
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      undefined,
      undefined,
      context(root) as unknown as ExtensionToolContext,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(12 * 1024);
    expect(text).not.toContain("\u001B");
    expect(result.isError).toBe(true);
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("denies execution from a different worktree", async () => {
    const root = await workspace();
    const other = await workspace();
    const host = mockHost();
    createLspExtension({ agentDir: join(root, "agent") })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("on", ctx);
    const tool = host.tools.get("lsp");
    if (tool === undefined) throw new Error("missing tool");
    const result = await tool.execute(
      "id",
      { action: "status" },
      undefined,
      undefined,
      context(other) as unknown as ExtensionToolContext,
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("different workspace") });
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("auto-enables from user config on session start", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "lsp.json"), JSON.stringify({ enabled: true }));
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, context(root));
    expect(host.active).toContain("lsp");
    expect(host.tools.get("lsp")?.prepareLoadout?.({} as never)).toBeUndefined();
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, context(root));
  });

  it("auto-enables on a new session without a startup flag", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "lsp.json"), JSON.stringify({ enabled: true }));
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    await emit(host, "session_start", { type: "session_start", reason: "new" }, context(root));
    expect(host.active).toContain("lsp");
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, context(root));
  });

  it("keeps user config false disabled but allows an explicit flag", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "lsp.json"), JSON.stringify({ enabled: false }));
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, context(root));
    expect(host.active).not.toContain("lsp");
    host.flags.set("lsp", true);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, context(root));
    expect(host.active).toContain("lsp");
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, context(root));
  });

  it("honors the project veto over a user enabled value", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(agentDir, "lsp.json"), JSON.stringify({ enabled: true }));
    await writeFile(join(root, ".pi", "lsp.json"), JSON.stringify({ enabled: false }));
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, context(root));
    expect(host.active).not.toContain("lsp");
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, context(root));
  });

  it("keeps a manual off for the rest of the session", async () => {
    const root = await workspace();
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "lsp.json"), JSON.stringify({ enabled: true }));
    const host = mockHost();
    createLspExtension({ agentDir })(host.pi);
    const ctx = context(root);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    await toggle("off", ctx);
    expect(host.active).not.toContain("lsp");
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });

  it("does not publish an owner when off arrives during config loading", async () => {
    const root = await workspace();
    const host = mockHost();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    createLspExtension({
      agentDir: "/tmp/none",
      enabled: true,
      loadConfig: async () => {
        entered();
        await gate;
        return {
          config: {
            user: {},
            project: {},
            projectDisabled: false,
            server: {},
            disabledLanguages: new Set(),
            roots: {},
          },
          diagnostics: [],
        };
      },
    })(host.pi);
    const ctx = context(root);
    const session = emit(host, "session_start", { type: "session_start", reason: "startup" }, ctx);
    await started;
    const toggle = host.commands.get("lsp");
    if (toggle === undefined) throw new Error("missing command");
    const off = toggle("off", ctx);
    release();
    await session;
    await off;
    expect(host.active).not.toContain("lsp");
    expect(host.setActiveCalls.flat()).not.toContain("lsp");
  });

  it("cleans up on session_shutdown", async () => {
    const host = mockHost();
    createLspExtension({ agentDir: "/tmp/none" })(host.pi);
    host.flags.set("lsp", true);
    await emit(host, "session_start", { type: "session_start", reason: "startup" }, context("/tmp"));
    await emit(host, "session_shutdown", { type: "session_shutdown", reason: "quit" }, context("/tmp"));
    expect(host.active).not.toContain("lsp");
  });
});
