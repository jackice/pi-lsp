import type { QueryItem } from "../core/query.js";

export type DiagnosticCounts = Map<string, number>;

export function countsFrom(items: readonly QueryItem[]): DiagnosticCounts {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = `${item.severity ?? "diagnostic"}|${item.code ?? ""}|${item.message ?? ""}|${item.line}:${item.column}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** 保守 multiset 比较；位置变化按新增处理并明确说明。 */
export function describeDelta(file: string, baseline: DiagnosticCounts | undefined, current: DiagnosticCounts): string {
  if (baseline === undefined) return `${file}: current ${countSummary(current)} (baseline not established)`;
  const added: string[] = [];
  const removed: string[] = [];
  for (const [key, count] of current) {
    const delta = count - (baseline.get(key) ?? 0);
    for (let index = 0; index < delta; index += 1) added.push(key);
  }
  for (const [key, count] of baseline) {
    const delta = count - (current.get(key) ?? 0);
    for (let index = 0; index < delta; index += 1) removed.push(key);
  }
  if (added.length === 0 && removed.length === 0) return `${file}: no new diagnostics`;
  const pieces: string[] = [];
  if (added.length > 0) pieces.push(`new: ${countSummary(listToCounts(added))}`);
  if (removed.length > 0) pieces.push(`resolved: ${countSummary(listToCounts(removed))}`);
  return `${file}: ${pieces.join("; ")}`;
}

export function countSummary(counts: DiagnosticCounts): string {
  const totals = new Map<string, number>();
  for (const [key, count] of counts) {
    const severity = key.split("|")[0] ?? "diagnostic";
    totals.set(severity, (totals.get(severity) ?? 0) + count);
  }
  if (totals.size === 0) return "0 diagnostics";
  return [...totals].map(([severity, count]) => `${count} ${severity}`).join(", ");
}

function listToCounts(items: string[]): DiagnosticCounts {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
}
