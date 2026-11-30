import { describe, expect, it } from "vitest";
import { countsFrom, describeDelta } from "../../src/pi/diagnostics-delta.js";
import type { QueryItem } from "../../src/core/query.js";

function item(overrides: Partial<QueryItem> = {}): QueryItem {
  return {
    path: "a.ts",
    line: 1,
    column: 1,
    text: "",
    severity: "error",
    code: "E1",
    message: "bad",
    ...overrides,
  };
}

describe("diagnostic delta", () => {
  it("reports current counts when no baseline exists", () => {
    expect(describeDelta("a.ts", undefined, countsFrom([item(), item()]))).toBe(
      "a.ts: current 2 error (baseline not established)",
    );
  });

  it("computes a conservative multiset delta", () => {
    const baseline = countsFrom([item(), item()]);
    const current = countsFrom([item(), item({ line: 2, column: 3 })]);
    const text = describeDelta("a.ts", baseline, current);
    expect(text).toContain("new: 1 error");
    expect(text).toContain("resolved: 1 error");
  });

  it("reports no change and separations by severity", () => {
    const counts = countsFrom([item(), item({ severity: "warning", code: "W1" })]);
    expect(describeDelta("a.ts", counts, counts)).toBe("a.ts: no new diagnostics");
    expect(describeDelta("a.ts", undefined, counts)).toContain("1 error, 1 warning");
  });

  it("counts duplicates independently", () => {
    const baseline = countsFrom([item()]);
    const current = countsFrom([item(), item(), item()]);
    expect(describeDelta("a.ts", baseline, current)).toBe("a.ts: new: 2 error");
  });
});
