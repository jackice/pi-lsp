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
});
