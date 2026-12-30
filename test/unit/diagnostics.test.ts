import { describe, expect, it } from "vitest";
import { DiagnosticStore, type DiagnosticClient } from "../../src/core/diagnostics.js";
import { ProtocolError } from "../../src/protocol/client.js";

interface Call {
  method: string;
  params: unknown;
}

function client(responses: unknown[]): { client: DiagnosticClient; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      request: async <R>(method: string, params: unknown): Promise<R> => {
        calls.push({ method, params });
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next as R;
      },
    },
  };
}

const tracked = new Map([["file:///a.ts", { version: 2, hash: "h2" }]]);

function store(diagnosticClient: DiagnosticClient, capabilities: Record<string, unknown> = {}): DiagnosticStore {
  return new DiagnosticStore({
    client: diagnosticClient,
    generation: 1,
    capabilities,
    isTracked: (uri) => tracked.get(uri),
  });
}

const diagnostic = {
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
  severity: 1,
  code: "E1",
  source: "ts",
  message: "bad",
};

describe("DiagnosticStore push", () => {
  it("marks matching versions fresh and missing versions unverified", () => {
    const { client: fake } = client([]);
    const diagnostics = store(fake);
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [diagnostic] })).toEqual({
      accepted: true,
      freshness: "fresh",
    });
    expect(diagnostics.get("file:///a.ts")?.freshness).toBe("fresh");
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", diagnostics: [] })).toEqual({
      accepted: false,
      reason: "unverified result does not overwrite fresh",
    });
    expect(diagnostics.get("file:///a.ts")?.freshness).toBe("fresh");
    expect(diagnostics.acceptPush({ uri: "file:///b.ts", diagnostics: [] })).toEqual({
      accepted: false,
      reason: "uri is not tracked",
    });
  });

  it("accepts a missing-version push as unverified when no fresh result exists", () => {
    const { client: fake } = client([]);
    const diagnostics = store(fake);
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", diagnostics: [diagnostic] })).toEqual({
      accepted: true,
      freshness: "unverified",
    });
  });

  it("discards a push after the URI is no longer tracked", () => {
    const trackedNow = new Map([["file:///a.ts", { version: 2, hash: "h2" }]]);
    const { client: fake } = client([]);
    const diagnostics = new DiagnosticStore({
      client: fake,
      generation: 1,
      capabilities: {},
      isTracked: (uri) => trackedNow.get(uri),
    });
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [] })).toMatchObject({ accepted: true });
    trackedNow.delete("file:///a.ts");
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [] })).toMatchObject({
      accepted: false,
      reason: "uri is not tracked",
    });
  });

  it("accepts continuous edits and rejects an older version", () => {
    const trackedNow = new Map([["file:///a.ts", { version: 2, hash: "h2" }]]);
    const { client: fake } = client([]);
    const diagnostics = new DiagnosticStore({
      client: fake,
      generation: 1,
      capabilities: {},
      isTracked: (uri) => trackedNow.get(uri),
    });
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [diagnostic] })).toMatchObject({ accepted: true, freshness: "fresh" });
    trackedNow.set("file:///a.ts", { version: 3, hash: "h3" });
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 3, diagnostics: [diagnostic] })).toMatchObject({ accepted: true, freshness: "fresh" });
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [] })).toMatchObject({
      accepted: false,
      reason: "stale version",
    });
  });

  it("discards stale, future and untracked pushes", () => {
    const { client: fake } = client([]);
    const diagnostics = store(fake);
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 1, diagnostics: [] })).toMatchObject({
      accepted: false,
      reason: "stale version",
    });
    expect(diagnostics.acceptPush({ uri: "file:///a.ts", version: 3, diagnostics: [] })).toMatchObject({
      accepted: false,
      reason: "future version",
    });
    expect(diagnostics.acceptPush({ uri: "file:///b.ts", version: 1, diagnostics: [] })).toMatchObject({
      accepted: false,
    });
    expect(diagnostics.get("file:///a.ts")).toBeUndefined();
  });

  it("limits per-URI count and byte size and reports truncation", () => {
    const { client: fake } = client([]);
    const diagnostics = new DiagnosticStore({
      client: fake,
      generation: 1,
      capabilities: {},
      isTracked: (uri) => tracked.get(uri),
      limits: { maxPerUri: 2, maxBytesPerUri: 500 },
    });
    const outcome = diagnostics.acceptPush({
      uri: "file:///a.ts",
      version: 2,
      diagnostics: [diagnostic, diagnostic, diagnostic],
    });
    expect(outcome).toMatchObject({ accepted: true });
    const record = diagnostics.get("file:///a.ts");
    expect(record?.diagnostics).toHaveLength(2);
    expect(record).toMatchObject({ truncated: true, dropped: 1 });
  });

  it("counts invalid diagnostic entries instead of dropping them silently", () => {
    const { client: fake } = client([]);
    const diagnostics = store(fake);
    const outcome = diagnostics.acceptPush({
      uri: "file:///a.ts",
      version: 2,
      diagnostics: [
        diagnostic,
        { message: "bad", range: { start: { line: 0, character: 0 }, end: "oops" } },
        "nope",
      ],
    });
    expect(outcome).toEqual({ accepted: true, freshness: "fresh" });
    expect(diagnostics.get("file:///a.ts")?.diagnostics).toHaveLength(1);
    expect(diagnostics.get("file:///a.ts")).toMatchObject({ invalid: 2, truncated: false });
  });

  it("marks pending and invalidates", () => {
    const { client: fake } = client([]);
    const diagnostics = store(fake);
    diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [diagnostic] });
    diagnostics.markPending("file:///a.ts");
    expect(diagnostics.get("file:///a.ts")?.freshness).toBe("pending");
    diagnostics.invalidate("file:///a.ts");
    expect(diagnostics.get("file:///a.ts")).toBeUndefined();
  });
});

describe("DiagnosticStore pull", () => {
  it("counts invalid entries from pull results", async () => {
    const { client: fake } = client([
      { kind: "full", items: [diagnostic, { message: "broken", range: { start: { line: 0, character: 0 }, end: 1 } }], resultId: "r1" },
    ]);
    const diagnostics = store(fake, { diagnosticProvider: { identifier: "ts" } });
    const result = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    expect(diagnostics.get("file:///a.ts")).toMatchObject({ invalid: 1 });
  });

  it("does not cache a resultId for pull results with invalid entries", async () => {
    const { client: fake, calls } = client([
      { kind: "full", items: [diagnostic, { message: "broken" }], resultId: "r1" },
      { kind: "full", items: [diagnostic], resultId: "r2" },
    ]);
    const diagnostics = store(fake, { diagnosticProvider: {} });
    const first = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(first.ok).toBe(true);
    const second = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(second.ok).toBe(true);
    expect(calls[1]?.params).not.toHaveProperty("previousResultId");
  });

  it("does not cache a resultId for truncated pull results", async () => {
    const { client: fake, calls } = client([
      {
        kind: "full",
        items: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            severity: 1,
            message: "x".repeat(100),
          },
        ],
        resultId: "r1",
      },
      { kind: "full", items: [diagnostic], resultId: "r2" },
    ]);
    const diagnostics = new DiagnosticStore({
      client: fake,
      generation: 1,
      capabilities: { diagnosticProvider: {} },
      isTracked: (uri) => tracked.get(uri),
      limits: { maxBytesPerUri: 10 },
    });
    const first = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(first.ok).toBe(true);
    expect(diagnostics.get("file:///a.ts")?.truncated).toBe(true);
    await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(calls[1]?.params).not.toHaveProperty("previousResultId");
  });

  it("does not reuse a cached resultId after a push replaces the pull record", async () => {
    const trackedNow = new Map([["file:///a.ts", { version: 2, hash: "h2" }]]);
    const { client: fake, calls } = client([
      { kind: "full", items: [diagnostic], resultId: "r1" },
      { kind: "full", items: [diagnostic], resultId: "r2" },
    ]);
    const diagnostics = new DiagnosticStore({
      client: fake,
      generation: 1,
      capabilities: { diagnosticProvider: {} },
      isTracked: (uri) => trackedNow.get(uri),
    });
    await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [] });
    await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(calls[1]?.params).not.toHaveProperty("previousResultId");
  });

  it("retries when a push replaces the record while a pull request is in flight", async () => {
    const gate = Promise.withResolvers<unknown>();
    const { client: fake, calls } = client([
      { kind: "full", items: [diagnostic], resultId: "r1" },
      gate.promise,
      { kind: "full", items: [diagnostic], resultId: "r3" },
    ]);
    const diagnostics = store(fake, { diagnosticProvider: {} });
    await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    const inFlight = diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    diagnostics.acceptPush({ uri: "file:///a.ts", version: 2, diagnostics: [] });
    gate.resolve({ kind: "unchanged" });
    const result = await inFlight;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.unchanged).toBe(false);
    expect(result.record).toMatchObject({ source: "pull", resultId: "r3" });
    expect(result.record.diagnostics).toHaveLength(1);
    const retryParams = calls[2]?.params as { previousResultId?: string } | undefined;
    expect(retryParams?.previousResultId).toBeUndefined();
  });

  it("shares one absolute deadline across unchanged retries", async () => {
    let now = 0;
    const calls: Array<{ timeoutMs: number | undefined; previousResultId: string | undefined }> = [];
    let storeRef: DiagnosticStore | undefined;
    const responses: unknown[] = [
      { kind: "full", items: [diagnostic], resultId: "r1" },
      { kind: "unchanged" },
      { kind: "full", items: [diagnostic], resultId: "r2" },
    ];
    const fake: DiagnosticClient = {
      request: async <R>(_method: string, params: unknown, options?: { timeoutMs?: number }): Promise<R> => {
        calls.push({
          timeoutMs: options?.timeoutMs,
          previousResultId: (params as { previousResultId?: string }).previousResultId,
        });
        if (calls.length === 1) now += 100;
        if (calls.length === 2) {
          now += 400;
          storeRef?.invalidate("file:///a.ts");
        }
        return responses.shift() as R;
      },
    };
    const diagnostics = new DiagnosticStore({
      client: fake,
      generation: 1,
      capabilities: { diagnosticProvider: {} },
      isTracked: (uri) => tracked.get(uri),
      now: () => now,
    });
    storeRef = diagnostics;
    await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    const second = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(second.ok).toBe(true);
    expect(calls[1]).toEqual({ timeoutMs: 1_000, previousResultId: "r1" });
    expect(calls[2]).toEqual({ timeoutMs: 600, previousResultId: undefined });
  });

  it("returns timeout when the pull retry budget is exhausted", async () => {
    let now = 0;
    const calls: number[] = [];
    let storeRef: DiagnosticStore | undefined;
    const responses: unknown[] = [
      { kind: "full", items: [diagnostic], resultId: "r1" },
      { kind: "unchanged" },
    ];
    const fake: DiagnosticClient = {
      request: async <R>(_method: string, _params: unknown, options?: { timeoutMs?: number }): Promise<R> => {
        calls.push(options?.timeoutMs ?? -1);
        if (calls.length === 2) {
          now += 1_000;
          storeRef?.invalidate("file:///a.ts");
        }
        return responses.shift() as R;
      },
    };
    const diagnostics = new DiagnosticStore({
      client: fake,
      generation: 1,
      capabilities: { diagnosticProvider: {} },
      isTracked: (uri) => tracked.get(uri),
      now: () => now,
    });
    storeRef = diagnostics;
    await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    const second = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(second).toMatchObject({ ok: false, status: "timeout" });
    expect(calls).toHaveLength(2);
  });

  it("reuses resultId only for the same version and hash", async () => {
    const { client: fake, calls } = client([
      { kind: "full", items: [diagnostic], resultId: "r1" },
      { kind: "unchanged" },
      { kind: "full", items: [], resultId: "r2" },
    ]);
    const diagnostics = store(fake, { diagnosticProvider: { identifier: "ts" } });
    const first = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(first).toMatchObject({ ok: true, unchanged: false });
    const unchanged = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(unchanged).toMatchObject({ ok: true, unchanged: true });
    expect(calls[1]?.params).toMatchObject({ previousResultId: "r1" });
    const changed = await diagnostics.pull({ uri: "file:///a.ts", version: 3, hash: "h3", timeoutMs: 1_000 });
    expect(changed).toMatchObject({ ok: true, unchanged: false });
    expect(calls[2]?.params).not.toHaveProperty("previousResultId");
  });

  it("re-pulls without resultId when unchanged cannot be trusted", async () => {
    const { client: fake, calls } = client([
      { kind: "full", items: [diagnostic], resultId: "r1" },
      { kind: "full", items: [], resultId: "r2" },
    ]);
    const diagnostics = store(fake, { diagnosticProvider: {} });
    await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    diagnostics.markPending("file:///a.ts");
    const result = await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 1_000 });
    expect(result).toMatchObject({ ok: true, unchanged: false });
    expect(calls[1]?.params).not.toHaveProperty("previousResultId");
  });

  it("recovers after a pull timeout with a full result", async () => {
    const { client: fake } = client([
      new ProtocolError("E_TIMEOUT", "slow"),
      { kind: "full", items: [diagnostic], resultId: "r1" },
    ]);
    const diagnostics = store(fake, { diagnosticProvider: {} });
    expect(await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 10 })).toMatchObject({
      ok: false,
      status: "timeout",
    });
    expect(await diagnostics.pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 10 })).toMatchObject({
      ok: true,
      unchanged: false,
    });
  });

  it("reports unsupported, timeout and cancellation", async () => {
    const { client: fake } = client([]);
    expect(await store(fake).pull({ uri: "file:///a.ts", version: 2, hash: "h2", timeoutMs: 10 })).toMatchObject({
      ok: false,
      status: "unsupported",
    });

    const timeoutClient = client([new ProtocolError("E_TIMEOUT", "slow")]).client;
    expect(
      await store(timeoutClient, { diagnosticProvider: {} }).pull({
        uri: "file:///a.ts",
        version: 2,
        hash: "h2",
        timeoutMs: 10,
      }),
    ).toMatchObject({ ok: false, status: "timeout" });

    const cancelClient = client([new ProtocolError("E_CANCELLED", "stop")]).client;
    expect(
      await store(cancelClient, { diagnosticProvider: {} }).pull({
        uri: "file:///a.ts",
        version: 2,
        hash: "h2",
        timeoutMs: 10,
      }),
    ).toMatchObject({ ok: false, status: "cancelled" });
  });

  it("rejects malformed responses", async () => {
    const malformed = client([{ kind: "full" }]).client;
    expect(
      await store(malformed, { diagnosticProvider: {} }).pull({
        uri: "file:///a.ts",
        version: 2,
        hash: "h2",
        timeoutMs: 10,
      }),
    ).toMatchObject({ ok: false, status: "protocol" });
  });
});
