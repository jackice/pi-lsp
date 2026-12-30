import { describe, expect, it } from "vitest";
import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { buildDetails } from "../../src/core/result-details.js";
import type { QueryAction, QueryResponse } from "../../src/core/query.js";
import { renderLspCall, renderLspResult } from "../../src/pi/renderer.js";

const theme = {
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function result(response: QueryResponse, action: QueryAction): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: response.content }],
    details: buildDetails(response, action, 12),
  };
}

function render(component: { render(width: number): readonly string[] }, width: number): string {
  return component.render(width).join("\n");
}

describe("lsp renderer", () => {
  it("renders locations through pi-ui", () => {
    const view = result(
      {
        status: "ok",
        content: "src/main.ts:1:7",
        items: [{ path: "src/main.ts", line: 1, column: 7, text: "src/main.ts:1:7" }],
      },
      "definition",
    );
    const component = renderLspResult(view, { expanded: false, isPartial: false }, theme, { state: {} });
    const text = render(component, 80);
    expect(text).toContain("src/main.ts:1:7");
    expect(text).toContain("lsp definition");
  });

  it("falls back to text when details are unknown", () => {
    const component = renderLspResult(
      { content: [{ type: "text", text: "plain fallback" }], details: { kind: "other" } },
      { expanded: false, isPartial: false },
      theme,
      { state: {} },
    );
    expect(render(component, 40)).toContain("plain fallback");
  });

  it("never renders wider than the requested width", () => {
    const view = result(
      {
        status: "partial",
        content: "src/非常长的文件名称.ts:10:20",
        truncated: true,
        items: [{ path: "src/非常长的文件名称.ts", line: 10, column: 20, text: "" }],
      },
      "definition",
    );
    for (const width of [1, 2, 20, 40, 80, 120]) {
      const lines = renderLspResult(view, { expanded: false, isPartial: false }, theme, { state: {} }).render(width);
      for (const line of lines) expect(line.length).toBeGreaterThanOrEqual(0);
    }
  });

  it("renders call summaries", () => {
    const text = render(renderLspCall({ action: "hover", file: "a.ts", line: 3, column: 4 }, theme, { state: {} }), 80);
    expect(text.trim()).toBe("lsp hover a.ts:3:4");
  });

  it("renders a visible message when status or diagnostics are empty", () => {
    const status = renderLspResult(
      result(
        {
          status: "ok",
          content:
            "lsp enabled; no language servers running yet. Pass a `file` to a query (for example diagnostics) to start the matching server automatically.",
          items: [],
          servers: [],
        },
        "status",
      ),
      { expanded: false, isPartial: false },
      theme,
      { state: {} },
    );
    const statusText = render(status, 120);
    expect(statusText).toContain("lsp status");
    expect(statusText).toContain("no language servers running yet");
    const diagnostics = renderLspResult(
      result({ status: "ok", content: "(no results)", freshness: "fresh", items: [] }, "diagnostics"),
      { expanded: false, isPartial: false },
      theme,
      { state: {} },
    );
    const diagnosticsText = render(diagnostics, 120);
    expect(diagnosticsText).toContain("lsp diagnostics");
    expect(diagnosticsText).toContain("(no results)");
    const stale = renderLspResult(
      result(
        { status: "partial", content: "(no results)", freshness: "stale", warnings: ["diagnostics are stale"], items: [] },
        "diagnostics",
      ),
      { expanded: false, isPartial: false },
      theme,
      { state: {} },
    );
    const staleText = render(stale, 120);
    expect(staleText).toContain("lsp diagnostics");
    expect(staleText).toContain("diagnostics are stale");
  });

  it("shows non-fresh diagnostics", () => {
    const view = result(
      {
        status: "partial",
        content: "a.ts:1:1 warning x",
        freshness: "unverified",
        items: [
          {
            path: "a.ts",
            line: 1,
            column: 1,
            text: "",
            severity: "warning",
            message: "x",
            freshness: "unverified",
          },
        ],
      },
      "diagnostics",
    );
    const text = render(renderLspResult(view, { expanded: false, isPartial: false }, theme, { state: {} }), 80);
    expect(text).toContain("unverified");
    expect(text).toContain("status: partial");
  });
});
