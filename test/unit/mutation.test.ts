import { afterEach, describe, expect, it, vi } from "vitest";
import { MutationBatcher, extractChangedPaths } from "../../src/pi/mutation.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("extractChangedPaths", () => {
  it("uses edit/write input paths", () => {
    expect(
      extractChangedPaths({ toolName: "edit", input: { path: "src/a.ts" }, details: undefined, isError: false }),
    ).toEqual(["src/a.ts"]);
    expect(
      extractChangedPaths({ toolName: "write", input: { file_path: "/repo/b.ts" }, details: undefined, isError: false }),
    ).toEqual(["/repo/b.ts"]);
  });

  it("ignores failed edits", () => {
    expect(
      extractChangedPaths({ toolName: "edit", input: { path: "src/a.ts" }, details: undefined, isError: true }),
    ).toEqual([]);
  });

  it("reads hashline details V1 and handles moves, no-ops and unknown", () => {
    const details = {
      version: 1,
      status: "success",
      files: [
        { path: "a.ts", operation: "update", status: "success" },
        { path: "b.ts", sourcePath: "c.ts", operation: "move", status: "success" },
        { path: "noop.ts", operation: "noop", status: "success" },
        { path: "unknown.ts", operation: "unknown", status: "success" },
        { path: "failed.ts", operation: "update", status: "error" },
      ],
    };
    expect(extractChangedPaths({ toolName: "hashline", input: {}, details, isError: false })).toEqual([
      "a.ts",
      "b.ts",
      "c.ts",
    ]);
  });

  it("refuses truncated or unknown details", () => {
    expect(
      extractChangedPaths({
        toolName: "hashline",
        input: {},
        details: { version: 1, status: "success", truncated: true, files: [{ path: "a", operation: "update", status: "success" }] },
        isError: false,
      }),
    ).toEqual([]);
    expect(extractChangedPaths({ toolName: "hashline", input: {}, details: { version: 2 }, isError: false })).toEqual([]);
  });
});

describe("MutationBatcher", () => {
  it("waits for one debounce window and merges concurrent paths", async () => {
    vi.useFakeTimers();
    const seen: string[][] = [];
    const batcher = new MutationBatcher(async (paths) => {
      seen.push(paths);
      return "diagnostics: 1 new error";
    });
    const first = batcher.register(["a.ts"]);
    expect(first).toBeDefined();
    expect(batcher.register(["b.ts"])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(300);
    await expect(first).resolves.toBe("diagnostics: 1 new error");
    expect(seen).toEqual([["a.ts", "b.ts"]]);
  });

  it("honours the absolute deadline when paths keep arriving", async () => {
    vi.useFakeTimers();
    const seen: string[][] = [];
    const batcher = new MutationBatcher(async (paths) => {
      seen.push(paths);
      return undefined;
    });
    const first = batcher.register(["a.ts"]);
    await vi.advanceTimersByTimeAsync(200);
    batcher.register(["b.ts"]);
    await vi.advanceTimersByTimeAsync(50);
    batcher.register(["c.ts"]);
    await vi.advanceTimersByTimeAsync(50);
    await expect(first).resolves.toBeUndefined();
    expect(seen).toEqual([["a.ts", "b.ts", "c.ts"]]);
  });

  it("caps files and resolves undefined when the inspector fails", async () => {
    vi.useFakeTimers();
    const batcher = new MutationBatcher(
      async () => {
        throw new Error("boom");
      },
      { maxFiles: 2, debounceMs: 10 },
    );
    const promise = batcher.register(["a", "b", "c"]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(promise).resolves.toBeUndefined();
  });

  it("resolves pending work on dispose", async () => {
    vi.useFakeTimers();
    const batcher = new MutationBatcher(async () => "late");
    const promise = batcher.register(["a"]);
    batcher.dispose();
    await expect(promise).resolves.toBeUndefined();
  });

  it("keeps at most one active inspector and merges later batches", async () => {
    vi.useFakeTimers();
    let active = 0;
    let maxActive = 0;
    const gates: Array<PromiseWithResolvers<void>> = [];
    const batcher = new MutationBatcher(
      async (paths) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        await gate.promise;
        active -= 1;
        return paths.join(",");
      },
      { debounceMs: 10, deadlineMs: 10_000 },
    );
    const first = batcher.register(["a.ts"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(gates).toHaveLength(1);
    expect(active).toBe(1);
    const second = batcher.register(["b.ts"]);
    expect(second).toBeDefined();
    await vi.advanceTimersByTimeAsync(10);
    expect(gates).toHaveLength(1);
    expect(maxActive).toBe(1);
    gates[0]?.resolve();
    await expect(first).resolves.toBe("a.ts");
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(2);
    gates[1]?.resolve();
    await expect(second).resolves.toBe("b.ts");
    expect(maxActive).toBe(1);
  });

  it("keeps a single active inspector after a batch deadline expires", async () => {
    vi.useFakeTimers();
    let active = 0;
    let maxActive = 0;
    let aborted = false;
    const gates: Array<{ resolve: () => void; promise: Promise<void> }> = [];
    const batcher = new MutationBatcher(
      async (paths, signal) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        await gate.promise;
        active -= 1;
        return paths.join(",");
      },
      { debounceMs: 10, deadlineMs: 50 },
    );
    const first = batcher.register(["a.ts"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(gates).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(40);
    await expect(first).resolves.toBeUndefined();
    expect(aborted).toBe(true);
    const second = batcher.register(["b.ts"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(gates).toHaveLength(1);
    expect(maxActive).toBe(1);
    gates[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(2);
    gates[1]?.resolve();
    await expect(second).resolves.toBe("b.ts");
    expect(maxActive).toBe(1);
  });

  it("resolves a pending batch at its own deadline while the active inspector is stuck", async () => {
    vi.useFakeTimers();
    const stuck = Promise.withResolvers<void>();
    const batcher = new MutationBatcher(
      async () => {
        await stuck.promise;
        return "stuck";
      },
      { debounceMs: 10, deadlineMs: 30 },
    );
    const first = batcher.register(["a.ts"]);
    await vi.advanceTimersByTimeAsync(10);
    const second = batcher.register(["b.ts"]);
    expect(second).toBeDefined();
    await vi.advanceTimersByTimeAsync(30);
    await expect(first).resolves.toBeUndefined();
    if (second !== undefined) await expect(second).resolves.toBeUndefined();
    stuck.resolve();
    await vi.advanceTimersByTimeAsync(0);
    batcher.dispose();
  });

  it("aborts the active inspector and resolves waiters on dispose", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const forever = Promise.withResolvers<void>();
    const batcher = new MutationBatcher(
      async (_paths, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        await forever.promise;
        return "never";
      },
      { debounceMs: 10, deadlineMs: 10_000 },
    );
    const first = batcher.register(["a.ts"]);
    await vi.advanceTimersByTimeAsync(10);
    const second = batcher.register(["b.ts"]);
    batcher.dispose();
    expect(aborted).toBe(true);
    await expect(first).resolves.toBeUndefined();
    if (second !== undefined) await expect(second).resolves.toBeUndefined();
    expect(batcher.register(["c.ts"])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20);
  });
});
