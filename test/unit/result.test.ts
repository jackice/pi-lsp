import { describe, expect, it } from "vitest";
import { SnapshotPager, boundText } from "../../src/core/result.js";

const binding = {
  ownerId: "owner",
  worktreeRoot: "/repo",
  action: "references",
  generation: 3,
  inputHash: "abc",
};

describe("SnapshotPager", () => {
  it("creates an unpredictable cursor and pages deterministically", () => {
    const pager = new SnapshotPager();
    const pagination = pager.create(binding, ["a", "b", "c"], 1);
    expect(pagination).not.toBe("too_large");
    if (pagination === "too_large") return;
    expect(pagination.cursor).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const page = pager.page(pagination.cursor!, binding, 1);
    expect(page).toMatchObject({ status: "ok", items: ["b"], truncated: true });
    const last = pager.page(page.nextCursor!, binding, 1);
    expect(last).toMatchObject({ status: "ok", items: ["c"], truncated: false });
    expect(last.nextCursor).toBeUndefined();
  });

  it("rejects cross-owner and stale generations", () => {
    const pager = new SnapshotPager();
    const pagination = pager.create(binding, ["a", "b"], 1);
    if (pagination === "too_large") throw new Error("unexpected");
    expect(pager.page(pagination.cursor!, { ...binding, ownerId: "other" }, 1)).toMatchObject({ status: "denied" });
    expect(pager.peek(pagination.cursor!)).toMatchObject({ generation: 3 });
  });

  it("expires snapshots", () => {
    let now = 1_000;
    const pager = new SnapshotPager({ now: () => now, ttlMs: 100 });
    const pagination = pager.create(binding, ["a", "b"], 1);
    if (pagination === "too_large") throw new Error("unexpected");
    now = 1_101;
    expect(pager.page(pagination.cursor!, binding, 1)).toMatchObject({ status: "stale" });
  });

  it("advances by whole byte-budgeted items without skipping", () => {
    const pager = new SnapshotPager();
    const pagination = pager.create(binding, ["a".repeat(10), "b", "c"], 0);
    if (pagination === "too_large") throw new Error("unexpected");
    const first = pager.page(pagination.cursor!, binding, 10, () => true, 14);
    expect(first.items).toEqual(["a".repeat(10), "b"]);
    const second = pager.page(first.nextCursor!, binding, 10, () => true, 14);
    expect(second.items).toEqual(["c"]);
    expect(second.truncated).toBe(false);
  });

  it("returns the matching structured records for intermediate pages", () => {
    const pager = new SnapshotPager();
    const records = [{ n: 1 }, { n: 2 }, { n: 3 }];
    const pagination = pager.create(binding, ["a", "b", "c"], 0, records);
    if (pagination === "too_large") throw new Error("unexpected");
    const first = pager.page(pagination.cursor!, binding, 1);
    expect(first.records).toEqual([{ n: 1 }]);
    const second = pager.page(first.nextCursor!, binding, 1);
    expect(second.records).toEqual([{ n: 2 }]);
    const third = pager.page(second.nextCursor!, binding, 1);
    expect(third.records).toEqual([{ n: 3 }]);
  });

  it("annotates pages with original warnings, freshness and status", () => {
    const pager = new SnapshotPager();
    const pagination = pager.create(binding, ["a", "b"], 1);
    if (pagination === "too_large") throw new Error("unexpected");
    pager.annotate(pagination.cursor!, {
      warnings: ["diagnostics are unverified"],
      freshness: "unverified",
      status: "partial",
    });
    expect(pager.peek(pagination.cursor!)).toMatchObject({
      warnings: ["diagnostics are unverified"],
      freshness: "unverified",
      status: "partial",
    });
  });

  it("preserves annotated truncation on the final page", () => {
    const pager = new SnapshotPager();
    const pagination = pager.create(binding, ["a", "b"], 0);
    if (pagination === "too_large") throw new Error("unexpected");
    pager.annotate(pagination.cursor!, { truncated: true });
    const first = pager.page(pagination.cursor!, binding, 1);
    expect(first.truncated).toBe(true);
    const last = pager.page(first.nextCursor!, binding, 1);
    expect(last.truncated).toBe(true);
    expect(last.nextCursor).toBeUndefined();
  });

  it("checks external target validity", () => {
    const pager = new SnapshotPager();
    const pagination = pager.create(binding, ["a", "b"], 1);
    if (pagination === "too_large") throw new Error("unexpected");
    expect(pager.page(pagination.cursor!, binding, 1, () => false)).toMatchObject({ status: "stale" });
  });

  it("counts structured records toward the snapshot budget", () => {
    const pager = new SnapshotPager({ maxSnapshotBytes: 200 });
    const result = pager.create(binding, ["short"], 0, [{ text: "x".repeat(300) }]);
    expect(result).toBe("too_large");
    expect(pager.size()).toBe(0);
  });

  it("caps snapshots and rejects oversized payloads", () => {
    const pager = new SnapshotPager({ maxSnapshots: 2 });
    pager.create(binding, ["a", "b"], 1);
    pager.create(binding, ["c", "d"], 1);
    pager.create(binding, ["e", "f"], 1);
    expect(pager.size()).toBe(2);
    const huge = new SnapshotPager({ maxSnapshotBytes: 10 });
    expect(huge.create(binding, ["a".repeat(100)], 0)).toBe("too_large");
  });
});

describe("boundText", () => {
  it("keeps UTF-16 surrogate pairs intact", () => {
    const result = boundText("😀".repeat(100), 20);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("[truncated]");
    expect(result.text).not.toContain("\uFFFD");
  });
});
