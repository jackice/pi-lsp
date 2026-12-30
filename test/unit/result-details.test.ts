import { describe, expect, it } from "vitest";
import { DETAILS_MAX_BYTES, buildDetails } from "../../src/core/result-details.js";
import type { QueryItem } from "../../src/core/query.js";

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function location(index: number): QueryItem {
  return {
    path: `src/very/long/path/number/${index}/file-${index}.ts`,
    line: index + 1,
    column: (index % 80) + 1,
    text: "",
  };
}

describe("details V1", () => {
  it("caps records at 100 and serialized size at 12 KiB", () => {
    const details = buildDetails(
      { status: "partial", content: "", items: Array.from({ length: 500 }, (_, index) => location(index)) },
      "references",
      10,
    );
    expect(details.kind).toBe("pi-lsp");
    expect(details.version).toBe(1);
    expect(details.snapshot.kind).toBe("locations");
    if (details.snapshot.kind !== "locations") return;
    expect(details.snapshot.locations.length).toBeLessThanOrEqual(100);
    expect(bytes(details)).toBeLessThanOrEqual(DETAILS_MAX_BYTES);
    expect(details.truncation?.truncated).toBe(true);
  });

  it("clips giant hover text", () => {
    const details = buildDetails({ status: "ok", content: "x".repeat(20_000), items: [] }, "hover", 1);
    expect(details.snapshot.kind).toBe("hover");
    if (details.snapshot.kind !== "hover") return;
    expect(Buffer.byteLength(details.snapshot.text, "utf8")).toBeLessThanOrEqual(1024);
    expect(bytes(details)).toBeLessThanOrEqual(DETAILS_MAX_BYTES);
  });

  it("maps diagnostics and symbols without protocol objects", () => {
    const diagnostics = buildDetails(
      {
        status: "ok",
        content: "",
        freshness: "fresh",
        items: [
          {
            path: "a.ts",
            line: 1,
            column: 2,
            text: "",
            severity: "warning",
            code: "W1",
            message: "careful",
            freshness: "fresh",
          },
        ],
      },
      "diagnostics",
      3,
    );
    expect(diagnostics.snapshot).toMatchObject({
      kind: "diagnostics",
      freshness: "fresh",
      diagnostics: [{ path: "a.ts", severity: "warning", code: "W1", freshness: "fresh" }],
    });
    const symbols = buildDetails(
      {
        status: "ok",
        content: "",
        items: [{ path: "a.ts", line: 1, column: 1, text: "", name: "main", kind: "function", depth: 20 }],
      },
      "document_symbols",
      1,
    );
    expect(symbols.snapshot).toMatchObject({ kind: "symbols", symbols: [{ name: "main", depth: 8 }] });
  });

  it("falls back to a message snapshot", () => {
    const details = buildDetails({ status: "ok", content: "reloaded", items: [] }, "reload", 2);
    expect(details.snapshot).toEqual({ kind: "message", message: "reloaded" });
  });

  it("uses the tool message for empty structured snapshots", () => {
    const statusText =
      "lsp enabled; no language servers running yet. Pass a `file` to a query (for example diagnostics) to start the matching server automatically.";
    const status = buildDetails(
      { status: "ok", content: statusText, items: [], servers: [] },
      "status",
      1,
    );
    expect(status.snapshot).toEqual({ kind: "message", message: statusText });
    const diagnostics = buildDetails(
      { status: "ok", content: "(no results)", freshness: "fresh", items: [] },
      "diagnostics",
      4,
    );
    expect(diagnostics.snapshot).toEqual({ kind: "message", message: "(no results)" });
    const stale = buildDetails(
      { status: "partial", content: "(no results)", freshness: "stale", warnings: ["diagnostics are stale"], items: [] },
      "diagnostics",
      4,
    );
    expect(stale.snapshot).toEqual({ kind: "message", message: "(no results); diagnostics are stale" });
    const incomplete = buildDetails(
      {
        status: "partial",
        content: "diagnostics: incomplete result (not necessarily clean)",
        freshness: "fresh",
        warnings: ["diagnostics truncated (2 dropped)"],
        items: [],
      },
      "diagnostics",
      4,
    );
    expect(incomplete.snapshot).toEqual({
      kind: "message",
      message: "diagnostics: incomplete result (not necessarily clean); diagnostics truncated (2 dropped)",
    });
    const symbols = buildDetails({ status: "ok", content: "(no results)", items: [] }, "workspace_symbols", 2);
    expect(symbols.snapshot).toEqual({ kind: "message", message: "(no results)" });
    const locations = buildDetails({ status: "ok", content: "(no results)", items: [] }, "references", 2);
    expect(locations.snapshot).toEqual({ kind: "message", message: "(no results)" });
  });

  it("does not fabricate a total for truncated pages", () => {
    const details = buildDetails(
      { status: "partial", content: "", truncated: true, nextCursor: "c", items: [location(0)] },
      "references",
      1,
    );
    expect(details.truncation).toMatchObject({ truncated: true, shown: 1, unknownTotal: true });
    expect(details.truncation).not.toHaveProperty("total");
  });

  it("does not drop the envelope when status is non-ok", () => {
    const details = buildDetails({ status: "timeout", content: "slow", items: [] }, "references", 10);
    expect(details).toMatchObject({ kind: "pi-lsp", version: 1, status: "timeout", action: "references" });
  });
});
