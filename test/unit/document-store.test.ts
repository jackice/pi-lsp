import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSnapshot } from "../../src/core/document-io.js";
import { DocumentStore, type NotifyClient } from "../../src/core/document-store.js";
import type { FileSnapshot } from "../../src/core/document-io.js";

const temporary: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-lsp-docs-"));
  temporary.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function snapshot(uri: string, text: string, hash = text): FileSnapshot {
  return { path: uri.replace("file://", ""), uri, text, hash, size: Buffer.byteLength(text) };
}

function byteTotal(store: DocumentStore): number {
  const value: unknown = Reflect.get(store, "totalBytes");
  if (typeof value !== "number") throw new Error("totalBytes is missing");
  return value;
}

function scriptedClient(shouldFail: (method: string) => boolean): {
  client: NotifyClient;
  calls: Array<{ method: string; params: unknown }>;
} {
  const calls: Array<{ method: string; params: unknown }> = [];
  return {
    calls,
    client: {
      notify: async (method, params) => {
        calls.push({ method, params });
        if (shouldFail(method)) throw new Error(`${method} failed`);
      },
    },
  };
}

function recorder(): { client: NotifyClient; calls: Array<{ method: string; params: unknown }> } {
  const calls: Array<{ method: string; params: unknown }> = [];
  return {
    calls,
    client: {
      notify: async (method, params) => {
        calls.push({ method, params });
      },
    },
  };
}

describe("readSnapshot", () => {
  it("reads UTF-8 text and hashes bytes", async () => {
    const dir = await tempDir();
    const path = join(dir, "a.ts");
    await writeFile(path, "const x = 1;\n");
    const result = await readSnapshot(path, `file://${path}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.text).toBe("const x = 1;\n");
    expect(result.value.hash).toHaveLength(64);
  });

  it("rejects binary and invalid UTF-8", async () => {
    const dir = await tempDir();
    const binary = join(dir, "a.bin");
    await writeFile(binary, Buffer.from([0, 1, 2]));
    expect(await readSnapshot(binary, "file:///a.bin")).toMatchObject({ ok: false, code: "E_BINARY" });
    const invalid = join(dir, "b.txt");
    await writeFile(invalid, Buffer.from([0xff, 0xfe]));
    expect(await readSnapshot(invalid, "file:///b.txt")).toMatchObject({ ok: false, code: "E_ENCODING" });
  });

  it("rejects files above 2 MiB", async () => {
    const dir = await tempDir();
    const path = join(dir, "big.txt");
    await writeFile(path, Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    expect(await readSnapshot(path, "file:///big.txt")).toMatchObject({ ok: false, code: "E_TOO_LARGE" });
  });
});

describe("DocumentStore", () => {
  it("opens then sends full changes with monotonic versions", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({ client, generation: 1, capabilities: { textDocumentSync: 2 } });
    const uri = "file:///a.ts";
    expect(await store.syncSnapshot(snapshot(uri, "a"))).toMatchObject({ ok: true, version: 1, didOpen: true });
    expect(await store.syncSnapshot(snapshot(uri, "ab"))).toMatchObject({ ok: true, version: 2, didOpen: true });
    expect(calls.map((call) => call.method)).toEqual(["textDocument/didOpen", "textDocument/didChange"]);
    const change = calls[1]?.params;
    expect(change).toMatchObject({ textDocument: { uri, version: 2 }, contentChanges: [{ text: "ab" }] });
  });

  it("does not resend the same content", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({ client, generation: 1, capabilities: { textDocumentSync: 1 } });
    await store.syncSnapshot(snapshot("file:///a.ts", "a", "h1"));
    await store.syncSnapshot(snapshot("file:///a.ts", "a", "h1"));
    expect(calls).toHaveLength(1);
  });

  it("sends a full-range replacement for incremental synchronization", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({ client, generation: 1, capabilities: { textDocumentSync: 2 } });
    const uri = "file:///a.ts";
    await store.syncSnapshot(snapshot(uri, "one\ntwo\n"));
    await store.syncSnapshot(snapshot(uri, "three\n"));
    expect(calls[1]).toMatchObject({
      method: "textDocument/didChange",
      params: {
        contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } }, text: "three\n" }],
      },
    });
  });

  it("reopens when the server has no change support", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 0 } },
    });
    const uri = "file:///a.ts";
    await store.syncSnapshot(snapshot(uri, "a"));
    await store.syncSnapshot(snapshot(uri, "b"));
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
    expect(calls[2]).toMatchObject({ params: { textDocument: { version: 2 } } });
  });

  it("tracks without notifications when openClose is disabled", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: false, change: 0 } },
    });
    const result = await store.syncSnapshot(snapshot("file:///a.ts", "a"));
    expect(result).toMatchObject({ ok: true, didOpen: false });
    expect(store.current("file:///a.ts")).toMatchObject({ text: "a", didOpen: false });
    expect(calls).toEqual([]);
  });

  it("returns unsupported for openClose=false with change support", async () => {
    const { client } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: false, change: 2 } },
    });
    expect(await store.syncSnapshot(snapshot("file:///a.ts", "a"))).toMatchObject({ ok: false, code: "E_UNSUPPORTED" });
  });

  it("tracks numeric None without notifying", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({ client, generation: 1, capabilities: { textDocumentSync: 0 } });
    const result = await store.syncSnapshot(snapshot("file:///a.ts", "a"));
    expect(result).toMatchObject({ ok: true, didOpen: false });
    expect(calls).toEqual([]);
  });

  it("sends object incremental changes with a full-range replacement", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
    });
    const uri = "file:///a.ts";
    await store.syncSnapshot(snapshot(uri, "one\ntwo\n"));
    await store.syncSnapshot(snapshot(uri, "three\n"));
    expect(calls[1]).toMatchObject({
      method: "textDocument/didChange",
      params: { contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } } }] },
    });
  });

  it("returns E_BUSY when the version high-water ledger is full", async () => {
    const { client } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: 1 },
      highWaterLimit: 1,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "a"));
    await store.close("file:///a.ts");
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "b"))).toMatchObject({ ok: false, code: "E_BUSY" });
  });

  it("keeps versions monotonic across close and reopen", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({ client, generation: 1, capabilities: { textDocumentSync: 1 } });
    const uri = "file:///a.ts";
    await store.syncSnapshot(snapshot(uri, "a"));
    await store.close(uri);
    const reopened = await store.syncSnapshot(snapshot(uri, "b"));
    expect(reopened).toMatchObject({ ok: true, version: 2 });
    expect(calls[1]?.method).toBe("textDocument/didClose");
    expect(calls[2]).toMatchObject({ method: "textDocument/didOpen", params: { textDocument: { version: 2 } } });
  });

  it("evicts the least recently used document but not an in-use one", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: 1 },
      maxDocuments: 1,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "a"));
    const release = store.acquire("file:///a.ts");
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "b"))).toMatchObject({ ok: false, code: "E_BUSY" });
    release();
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "b"))).toMatchObject({ ok: true });
    expect(calls.some((call) => call.method === "textDocument/didClose")).toBe(true);
  });

  it("rebuilds a document when didOpen fails after didClose", async () => {
    const uri = "file:///a.ts";
    let opens = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didOpen" && ++opens === 2);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 0 } },
    });
    expect(await store.syncSnapshot(snapshot(uri, "a"))).toMatchObject({ ok: true, version: 1 });
    expect(await store.syncSnapshot(snapshot(uri, "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
    const rebuilt = await store.syncSnapshot(snapshot(uri, "b"));
    expect(rebuilt).toMatchObject({ ok: true, synced: true, version: 3, didOpen: true });
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
    expect(store.current(uri)).toMatchObject({ text: "b", didOpen: true });
  });

  it("rebuilds after a failed didChange instead of reusing uncertain state", async () => {
    const uri = "file:///a.ts";
    let changes = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didChange" && ++changes === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
    });
    expect(await store.syncSnapshot(snapshot(uri, "a"))).toMatchObject({ ok: true, version: 1 });
    expect(await store.syncSnapshot(snapshot(uri, "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    const rebuilt = await store.syncSnapshot(snapshot(uri, "b"));
    expect(rebuilt).toMatchObject({ ok: true, synced: true, version: 3, didOpen: true });
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });

  it("reopens after a failed didClose during close", async () => {
    const uri = "file:///a.ts";
    let closes = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didClose" && ++closes === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
    });
    await store.syncSnapshot(snapshot(uri, "a"));
    await expect(store.close(uri)).resolves.toBeUndefined();
    const reopened = await store.syncSnapshot(snapshot(uri, "a"));
    expect(reopened).toMatchObject({ ok: true, synced: true, version: 2, didOpen: true });
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });

  it("keeps the rebuild flag when didClose fails during recovery", async () => {
    const uri = "file:///a.ts";
    let changes = 0;
    let closes = 0;
    const { client, calls } = scriptedClient(
      (method) =>
        (method === "textDocument/didChange" && ++changes === 1) ||
        (method === "textDocument/didClose" && ++closes === 1),
    );
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
    });
    await store.syncSnapshot(snapshot(uri, "a"));
    expect(await store.syncSnapshot(snapshot(uri, "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(await store.syncSnapshot(snapshot(uri, "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    const rebuilt = await store.syncSnapshot(snapshot(uri, "b"));
    expect(rebuilt).toMatchObject({ ok: true, synced: true, version: 3, didOpen: true });
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });

  it("keeps the document count within maxDocuments under concurrent syncs", async () => {
    const { client } = scriptedClient(() => false);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxDocuments: 1,
    });
    const results = await Promise.all([
      store.syncSnapshot(snapshot("file:///a.ts", "a")),
      store.syncSnapshot(snapshot("file:///b.ts", "b")),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(store.trackedUris()).toEqual(["file:///b.ts"]);
  });

  it("rejects growth that exceeds maxBytes and keeps the previous content", async () => {
    const { client } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: 1 },
      maxBytes: 10,
    });
    const uri = "file:///grow.ts";
    await store.syncSnapshot(snapshot(uri, "12345678"));
    const grown = await store.syncSnapshot(snapshot(uri, "1234567890123"));
    expect(grown).toMatchObject({ ok: false, code: "E_BUSY" });
    expect(store.current(uri)).toMatchObject({ text: "12345678" });
  });

  it("evicts idle documents when an open document grows", async () => {
    const { client, calls } = recorder();
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxBytes: 10,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "123456"));
    await store.syncSnapshot(snapshot("file:///b.ts", "12"));
    const grown = await store.syncSnapshot(snapshot("file:///a.ts", "123456789"));
    expect(grown).toMatchObject({ ok: true, synced: true });
    expect(store.trackedUris()).toEqual(["file:///a.ts"]);
    expect(store.current("file:///a.ts")).toMatchObject({ text: "123456789" });
    expect(calls.some((call) => call.method === "textDocument/didClose")).toBe(true);
  });

  it("keeps byte accounting consistent when concurrent syncs evict", async () => {
    const client: NotifyClient = {
      notify: () => Promise.resolve(),
    };
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxDocuments: 1,
      maxBytes: 1_000,
    });
    await store.syncSnapshot(snapshot("file:///old.ts", "aaaa"));
    await Promise.all([
      store.syncSnapshot(snapshot("file:///b.ts", "b")),
      store.syncSnapshot(snapshot("file:///c.ts", "c")),
    ]);
    expect(store.trackedUris()).toEqual(["file:///c.ts"]);
    expect(byteTotal(store)).toBe(1);
  });

  it("stops evicting when didClose fails during capacity eviction", async () => {
    let closes = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didClose" && ++closes === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxDocuments: 2,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "a"));
    await store.syncSnapshot(snapshot("file:///b.ts", "b"));
    const result = await store.syncSnapshot(snapshot("file:///c.ts", "c"));
    expect(result).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(store.trackedUris()).toEqual(["file:///a.ts", "file:///b.ts"]);
    expect(calls.filter((call) => call.method === "textDocument/didOpen")).toHaveLength(2);
    expect(await store.syncSnapshot(snapshot("file:///c.ts", "c"))).toMatchObject({ ok: true });
    expect(store.trackedUris()).toEqual(["file:///b.ts", "file:///c.ts"]);
  });

  it("keeps capacity reserved when evicting didClose keeps failing", async () => {
    const { client, calls } = scriptedClient((method) => method === "textDocument/didClose");
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxDocuments: 1,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "a"));
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(store.trackedUris()).toEqual(["file:///a.ts"]);
    expect(calls.filter((call) => call.method === "textDocument/didOpen")).toHaveLength(1);
  });

  it("reserves capacity when didOpen fails without confirmation", async () => {
    let opens = 0;
    const { client, calls } = scriptedClient(
      (method) => (method === "textDocument/didOpen" && ++opens === 1) || method === "textDocument/didClose",
    );
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxDocuments: 1,
    });
    expect(await store.syncSnapshot(snapshot("file:///a.ts", "a"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(store.trackedUris()).toEqual(["file:///a.ts"]);
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(store.trackedUris()).toEqual(["file:///a.ts"]);
    expect(calls.filter((call) => call.method === "textDocument/didOpen")).toHaveLength(1);
  });

  it("recovers reserved capacity after an unconfirmed didOpen when didClose succeeds", async () => {
    let opens = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didOpen" && ++opens === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxDocuments: 1,
    });
    expect(await store.syncSnapshot(snapshot("file:///a.ts", "a"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "b"))).toMatchObject({ ok: true });
    expect(store.trackedUris()).toEqual(["file:///b.ts"]);
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });

  it("reserves the larger new size after a failed didChange", async () => {
    let changes = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didChange" && ++changes === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxBytes: 4,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "1"));
    expect(await store.syncSnapshot(snapshot("file:///a.ts", "123"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "123"))).toMatchObject({ ok: true });
    expect(store.trackedUris()).toEqual(["file:///b.ts"]);
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });

  it("keeps the larger previous size reserved after a failed didChange shrink", async () => {
    let changes = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didChange" && ++changes === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxBytes: 4,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "123"));
    expect(await store.syncSnapshot(snapshot("file:///a.ts", "1"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(await store.syncSnapshot(snapshot("file:///b.ts", "123"))).toMatchObject({ ok: true });
    expect(store.trackedUris()).toEqual(["file:///b.ts"]);
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });

  it("clears desynced after a successful eviction close", async () => {
    let changes = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didChange" && ++changes === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
      maxDocuments: 1,
    });
    await store.syncSnapshot(snapshot("file:///a.ts", "a"));
    expect(await store.syncSnapshot(snapshot("file:///a.ts", "b"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    expect(await store.syncSnapshot(snapshot("file:///c.ts", "c"))).toMatchObject({ ok: true });
    expect(await store.syncSnapshot(snapshot("file:///a.ts", "a"))).toMatchObject({ ok: true });
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });

  it("returns E_PROTOCOL when the initial didOpen fails and rebuilds on retry", async () => {
    const uri = "file:///a.ts";
    let opens = 0;
    const { client, calls } = scriptedClient((method) => method === "textDocument/didOpen" && ++opens === 1);
    const store = new DocumentStore({
      client,
      generation: 1,
      capabilities: { textDocumentSync: { openClose: true, change: 2 } },
    });
    expect(await store.syncSnapshot(snapshot(uri, "a"))).toMatchObject({ ok: false, code: "E_PROTOCOL" });
    const retried = await store.syncSnapshot(snapshot(uri, "a"));
    expect(retried).toMatchObject({ ok: true, synced: true, version: 2, didOpen: true });
    expect(calls.map((call) => call.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didClose",
      "textDocument/didOpen",
    ]);
  });
});
