export type ChangeKind = "none" | "full" | "incremental";

export interface SyncCapability {
  openClose: boolean;
  change: ChangeKind;
  save: { includeText: boolean } | false;
}

export interface SaveCapability {
  includeText: boolean;
}

const CHANGE = { 0: "none", 1: "full", 2: "incremental" } as const;

export function normalizeSync(capabilities: Record<string, unknown>): SyncCapability {
  const raw = capabilities.textDocumentSync;
  if (typeof raw === "number") {
    return {
      openClose: raw !== 0,
      change: CHANGE[raw as 0 | 1 | 2] ?? "none",
      save: false,
    };
  }
  if (typeof raw === "object" && raw !== null) {
    const openClose = Reflect.get(raw, "openClose");
    const change = Reflect.get(raw, "change");
    const save = normalizeSave(Reflect.get(raw, "save"));
    return {
      openClose: openClose === true,
      change: typeof change === "number" ? CHANGE[change as 0 | 1 | 2] ?? "none" : "none",
      save,
    };
  }
  return { openClose: false, change: "none", save: false };
}

function normalizeSave(raw: unknown): { includeText: boolean } | false {
  if (raw === true) return { includeText: false };
  if (typeof raw === "object" && raw !== null) {
    return { includeText: Reflect.get(raw, "includeText") === true };
  }
  return false;
}

export interface Range {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export function fullDocumentRange(text: string): Range {
  return { start: { line: 0, character: 0 }, end: endPosition(text) };
}

export function endPosition(text: string): { line: number; character: number } {
  const lines = text.split("\n");
  if (text.endsWith("\n")) return { line: lines.length - 1, character: 0 };
  const last = lines[lines.length - 1] ?? "";
  const length = last.endsWith("\r") ? last.length - 1 : last.length;
  return { line: lines.length - 1, character: length };
}
