import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeConfig, parseUserConfig } from "../../src/config.js";
import { toFileUri } from "../../src/core/paths.js";
import { QueryService, type QueryContext } from "../../src/core/query.js";
import { ServerManager } from "../../src/core/server-manager.js";

const fakeServer = fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url));
const temporary: string[] = [];
const managers: ServerManager[] = [];

interface Harness {
  root: string;
  file: string;
  query: QueryService;
  context: QueryContext;
  manager: ServerManager;
}

async function setup(fileContent: string): Promise<Harness> {
  const created = await mkdtemp(join(tmpdir(), "pi-lsp-query-"));
  const root = await realpath(created);
  temporary.push(created);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "tsconfig.json"), "{}");
  const file = join(root, "src", "main.ts");
  await writeFile(file, fileContent);
  const manager = new ServerManager({
    ownerId: "test",
    agentDir: root,
    startupTimeoutMs: 3_000,
    maxActive: 1,
    idleTimeoutMs: 0,
    idleCheckMs: 0,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  managers.push(manager);
  const context: QueryContext = {
    ownerId: "test",
    worktreeRoot: root,
    agentDir: root,
    config: mergeConfig({}, {}, root),
    trusted: true,
  };
  return { root, file, query: new QueryService(manager), context, manager };
}

function configure(harness: Harness, env: Record<string, string>): void {
  const user = parseUserConfig(
    { servers: { typescript: { command: [process.execPath, fakeServer], env } } },
    "/tmp/lsp.json",
  ).config;
  harness.context.config = mergeConfig(user, {}, harness.root);
}

function storeCount(query: QueryService): number {
  const value: unknown = Reflect.get(query, "stores");
  if (!(value instanceof Map)) throw new Error("stores map is missing");
  return value.size;
}

function location(file: string, line: number, character: number): unknown {
  return {
    uri: toFileUri(file),
    range: { start: { line, character }, end: { line, character: character + 1 } },
  };
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("QueryService", () => {
  it("returns definition locations as 1-based code point positions", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, { FAKE_DEFINITION: JSON.stringify([location(harness.file, 0, 6)]) });
    const result = await harness.query.execute(
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      harness.context,
    );
    expect(result.status).toBe("ok");
    expect(result.content).toBe("src/main.ts:1:7");
  });

  it("converts UTF-16 target columns on the input file", async () => {
    const harness = await setup("const 😀 = 1;\n");
    configure(harness, {
      FAKE_DEFINITION: JSON.stringify([
        { uri: toFileUri(harness.file), range: { start: { line: 0, character: 8 }, end: { line: 0, character: 9 } } },
      ]),
    });
    const result = await harness.query.execute(
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      harness.context,
    );
    expect(result.content).toBe("src/main.ts:1:8");
  });

  it("paginates large reference lists and pages with a cursor", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_REFERENCES: JSON.stringify([
        location(harness.file, 0, 0),
        location(harness.file, 0, 6),
        location(harness.file, 0, 12),
      ]),
    });
    const first = await harness.query.execute(
      { action: "references", file: "src/main.ts", line: 1, column: 7, limit: 2 },
      harness.context,
    );
    expect(first.status).toBe("partial");
    expect(first.nextCursor).toBeDefined();
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("expected a cursor");
    const second = await harness.query.execute({ action: "page", cursor, limit: 2 }, harness.context);
    expect(second.status).toBe("ok");
    expect(second.content).toContain("src/main.ts:1:13");
    expect(second.nextCursor).toBeUndefined();
    expect(second.pageAction).toBe("references");
  });

  it("serves concurrent queries from one server generation", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_DEFINITION: JSON.stringify([location(harness.file, 0, 6)]),
    });
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        harness.query.execute(
          { action: "definition", file: "src/main.ts", line: 1, column: 7 },
          harness.context,
        ),
      ),
    );
    expect(results.every((result) => result.status === "ok")).toBe(true);
    const servers = harness.manager.status();
    expect(servers).toHaveLength(1);
    expect(servers[0]?.generation).toBe(1);
  });

  it("bounds 10k references without creating an oversized snapshot", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, { FAKE_REFERENCE_COUNT: "10000" });
    const first = await harness.query.execute(
      { action: "references", file: "src/main.ts", line: 1, column: 7, limit: 5 },
      harness.context,
    );
    expect(first.status).toBe("partial");
    expect(first.items).toHaveLength(5);
    expect(first.truncated).toBe(true);
    expect(Buffer.byteLength(first.content, "utf8")).toBeLessThanOrEqual(6 * 1024);
    expect(first.nextCursor).toBeUndefined();
    expect(first.warnings ?? []).toEqual(expect.arrayContaining([expect.stringContaining("too large")]));
  });

  it("re-checks page authorization and language disable", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, { FAKE_REFERENCE_COUNT: "20" });
    const first = await harness.query.execute(
      { action: "references", file: "src/main.ts", line: 1, column: 7, limit: 5 },
      harness.context,
    );
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("expected cursor");
    const untrusted = await harness.query.execute(
      { action: "page", cursor, limit: 5 },
      { ...harness.context, trusted: false },
    );
    expect(untrusted.status).toBe("denied");
    const disabled = await harness.query.execute(
      { action: "page", cursor, limit: 5 },
      {
        ...harness.context,
        config: { ...harness.context.config, disabledLanguages: new Set(["typescript"] as const) },
      },
    );
    expect(disabled.status).toBe("denied");
  });

  it("invalidates cursors when a target file changes", async () => {
    const harness = await setup("const value = 1;\n");
    await writeFile(join(harness.root, "src", "other.ts"), "export const other = 1;\n");
    configure(harness, {
      FAKE_REFERENCES: JSON.stringify([
        { uri: toFileUri(join(harness.root, "src", "other.ts")), range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } } },
        { uri: toFileUri(join(harness.root, "src", "other.ts")), range: { start: { line: 0, character: 21 }, end: { line: 0, character: 26 } } },
      ]),
    });
    const first = await harness.query.execute(
      { action: "references", file: "src/main.ts", line: 1, column: 7, limit: 1 },
      harness.context,
    );
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("expected a cursor");
    await writeFile(join(harness.root, "src", "other.ts"), "export const changed = 2;\n");
    const page = await harness.query.execute({ action: "page", cursor, limit: 1 }, harness.context);
    expect(page.status).toBe("stale");
  });

  it("lets an in-flight query finish when a reload is requested", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_DEFINITION: JSON.stringify([location(harness.file, 0, 6)]),
      FAKE_REQUEST_DELAY_MS: "300",
    });
    const query = harness.query.execute(
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      harness.context,
    );
    await vi.waitFor(() => {
      expect(harness.manager.status()[0]?.leaseCount).toBe(1);
    });
    const reload = harness.query.execute({ action: "reload", file: "src/main.ts" }, harness.context);
    const [result, reloaded] = await Promise.all([query, reload]);
    expect(result.status).toBe("ok");
    expect(result.content).toBe("src/main.ts:1:7");
    expect(reloaded.status).toBe("ok");
    expect(harness.manager.status()[0]?.generation).toBe(2);
  });

  it("invalidates cursors after a server reload", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_REFERENCES: JSON.stringify([location(harness.file, 0, 0), location(harness.file, 0, 6)]),
    });
    const first = await harness.query.execute(
      { action: "references", file: "src/main.ts", line: 1, column: 7, limit: 1 },
      harness.context,
    );
    expect(first.nextCursor).toBeDefined();
    const reload = await harness.query.execute({ action: "reload", file: "src/main.ts" }, harness.context);
    expect(reload.status).toBe("ok");
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("expected a cursor");
    const page = await harness.query.execute({ action: "page", cursor, limit: 1 }, harness.context);
    expect(page.status).toBe("stale");
  });

  it("limits concurrent queries per server and recovers after completion", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_DEFINITION: JSON.stringify([location(harness.file, 0, 6)]),
      FAKE_REQUEST_DELAY_MS: "400",
    });
    const query = () =>
      harness.query.execute({ action: "definition", file: "src/main.ts", line: 1, column: 7 }, harness.context);
    const results = await Promise.all(Array.from({ length: 5 }, () => query()));
    const okCount = results.filter((result) => result.status === "ok").length;
    const busy = results.filter((result) => result.code === "E_BUSY");
    expect(okCount).toBe(4);
    expect(busy).toHaveLength(1);
    expect(busy[0]?.status).toBe("pending");
    const after = await query();
    expect(after.status).toBe("ok");
  });

  it("sanitizes server-controlled symbol names", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_SYMBOLS: JSON.stringify([
        {
          name: "\u001B[31mevil\u001B[0m",
          kind: 13,
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
          selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
        },
      ]),
    });
    const result = await harness.query.execute({ action: "document_symbols", file: "src/main.ts" }, harness.context);
    expect(result.content).toContain("evil");
    expect(result.content).not.toContain("\u001B");
  });

  it("bounds hover output", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_HOVER: JSON.stringify({ contents: { kind: "markdown", value: "x".repeat(4000) } }),
    });
    const result = await harness.query.execute(
      { action: "hover", file: "src/main.ts", line: 1, column: 7 },
      harness.context,
    );
    expect(result.status).toBe("partial");
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBeLessThan(3_000);
  });

  it("returns document symbols", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_SYMBOLS: JSON.stringify([
        {
          name: "value",
          kind: 13,
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
          selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
        },
      ]),
    });
    const result = await harness.query.execute({ action: "document_symbols", file: "src/main.ts" }, harness.context);
    expect(result.status).toBe("ok");
    expect(result.content).toContain("value [variable] src/main.ts:1:7");
  });

  it("pulls diagnostics and keeps freshness", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_CAPS: JSON.stringify({ diagnosticProvider: { identifier: "fake" } }),
      FAKE_DIAGNOSTICS: JSON.stringify([
        {
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
          severity: 1,
          source: "fake",
          message: "bad value",
        },
      ]),
    });
    const result = await harness.query.execute({ action: "diagnostics", file: "src/main.ts" }, harness.context);
    expect(result.status).toBe("ok");
    expect(result.freshness).toBe("fresh");
    expect(result.content).toContain("src/main.ts:1:7 error fake: bad value");
  });

  it("reports invalid pushed diagnostics as an incomplete result", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_PUSH: JSON.stringify([
        { message: "bad", range: { start: { line: 0, character: 0 }, end: "oops" } },
      ]),
    });
    const result = await harness.query.execute({ action: "diagnostics", file: "src/main.ts" }, harness.context);
    expect(result.status).toBe("partial");
    expect(result.truncated).toBe(true);
    expect(result.freshness).toBe("fresh");
    expect(result.items).toEqual([]);
    expect(result.content).not.toContain("no results");
    expect(result.warnings ?? []).toEqual(expect.arrayContaining([expect.stringContaining("invalid")]));
  });

  it("marks byte-truncated diagnostics as incomplete", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_PUSH: JSON.stringify([
        {
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
          severity: 1,
          source: "fake",
          message: "x".repeat(70_000),
        },
      ]),
    });
    const result = await harness.query.execute({ action: "diagnostics", file: "src/main.ts" }, harness.context);
    expect(result.status).toBe("partial");
    expect(result.truncated).toBe(true);
    expect(result.freshness).toBe("fresh");
    expect(result.items).toEqual([]);
    expect(result.content).not.toContain("no results");
    expect(result.warnings ?? []).toEqual(expect.arrayContaining([expect.stringContaining("truncated")]));
  });

  it("keeps a valid empty diagnostic set clean", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, { FAKE_PUSH: JSON.stringify([]) });
    const result = await harness.query.execute({ action: "diagnostics", file: "src/main.ts" }, harness.context);
    expect(result.status).toBe("ok");
    expect(result.freshness).toBe("fresh");
    expect(result.truncated).toBeUndefined();
    expect(result.items).toEqual([]);
  });

  it("does not report a clean result without a diagnostic record", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {});
    const result = await harness.query.execute({ action: "diagnostics", file: "src/main.ts" }, harness.context);
    expect(result.status).toBe("pending");
    expect(result.content).toContain("not necessarily clean");
  });

  it("sanitizes manager-level initialize errors", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, {
      FAKE_INIT_ERROR: "1",
      FAKE_INIT_ERROR_MESSAGE: "\u001B[31mbad initialize\u001B[0m",
    });
    const result = await harness.query.execute(
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      harness.context,
    );
    expect(result.status).toBe("error");
    expect(result.content).not.toContain("\u001B");
    expect(result.content).toContain("bad initialize");
  });

  it("clears cached stores after the server crashes", async () => {
    const harness = await setup("const value = 1;\n");
    configure(harness, { FAKE_DEFINITION: JSON.stringify([location(harness.file, 0, 6)]) });
    const result = await harness.query.execute(
      { action: "definition", file: "src/main.ts", line: 1, column: 7 },
      harness.context,
    );
    expect(result.status).toBe("ok");
    expect(storeCount(harness.query)).toBe(1);
    const acquired = await harness.manager.acquire({
      language: "typescript",
      root: harness.root,
      worktreeRoot: harness.root,
      config: harness.context.config,
      trusted: true,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;
    await expect(acquired.lease.server.client.request("test/crash", {})).rejects.toBeDefined();
    acquired.lease.release();
    await vi.waitFor(() => {
      expect(harness.manager.status()).toEqual([]);
      expect(storeCount(harness.query)).toBe(0);
    });
  });

  it("refuses reload for a disabled language", async () => {
    const harness = await setup("const value = 1;\n");
    harness.context.config = {
      ...harness.context.config,
      disabledLanguages: new Set(["typescript"] as const),
    };
    const result = await harness.query.execute({ action: "reload", file: "src/main.ts" }, harness.context);
    expect(result).toMatchObject({ status: "denied" });
    expect(result.content).toContain("disabled");
  });

  it("reports unsupported file types and missing files", async () => {
    const harness = await setup("x\n");
    await writeFile(join(harness.root, "a.xyz"), "x");
    expect(
      await harness.query.execute({ action: "definition", file: "a.xyz", line: 1, column: 1 }, harness.context),
    ).toMatchObject({ status: "unsupported" });
    expect(
      await harness.query.execute({ action: "definition", file: "missing.ts", line: 1, column: 1 }, harness.context),
    ).toMatchObject({ status: "error" });
  });

  it("explains how to start a server when status finds none", async () => {
    const harness = await setup("const value = 1;\n");
    const result = await harness.query.execute({ action: "status" }, harness.context);
    expect(result.status).toBe("ok");
    expect(result.content).toContain("no language servers running");
    expect(result.content).toContain("Pass a `file` to a query");
    expect(harness.manager.status()).toEqual([]);
  });
});
