import type { DetailsV1 } from "../core/result-details.js";
import { isRecord } from "../core/guards.js";

export interface LspLocationLike {
  path: string;
  line: number;
  column: number;
  external?: boolean;
}

export interface LspSymbolLike {
  name: string;
  kind: string;
  path: string;
  line: number;
  column: number;
  depth?: number;
}

export interface LspDiagnosticLike {
  path: string;
  line: number;
  column: number;
  severity: "error" | "warning" | "info" | "hint" | "diagnostic";
  code?: string;
  message: string;
  freshness?: "fresh" | "stale" | "unverified" | "pending" | "none";
}

interface ViewModelBase {
  title: string;
  action: string;
  toolStatus: "pending" | "streaming" | "running" | "success" | "error" | "unknown";
  notice?: string;
  truncation?: { truncated: boolean; shown?: number; total?: number; unknownTotal?: boolean };
}

export type LspViewModelLike =
  | (ViewModelBase & { kind: "locations"; locations: LspLocationLike[] })
  | (ViewModelBase & { kind: "hover"; text: string })
  | (ViewModelBase & { kind: "symbols"; symbols: LspSymbolLike[] })
  | (ViewModelBase & { kind: "diagnostics"; diagnostics: LspDiagnosticLike[] })
  | (ViewModelBase & { kind: "server-status"; servers: Array<{ label: string; state: string }> })
  | (ViewModelBase & { kind: "message"; message: string; tone?: "muted" | "warning" | "error" });

export function toLspViewModel(details: unknown): LspViewModelLike | undefined {
  if (!isRecord(details)) return undefined;
  if (details.kind !== "pi-lsp" || details.version !== 1) return undefined;
  if (typeof details.action !== "string" || typeof details.status !== "string") return undefined;
  const snapshot = details.snapshot;
  if (!isRecord(snapshot) || typeof snapshot.kind !== "string") return undefined;
  const base: ViewModelBase = {
    title: `lsp ${details.action}`,
    action: details.action,
    toolStatus: toolStatus(details.status),
  };
  const notice = statusNotice(details.status);
  if (notice !== undefined) base.notice = notice;
  if (isRecord(details.truncation) && details.truncation.truncated === true) {
    base.truncation = {
      truncated: true,
      ...(typeof details.truncation.shown === "number" ? { shown: details.truncation.shown } : {}),
      ...(typeof details.truncation.total === "number" ? { total: details.truncation.total } : {}),
      ...(details.truncation.unknownTotal === true ? { unknownTotal: true } : {}),
    };
  }
  if (snapshot.kind === "locations" && Array.isArray(snapshot.locations)) {
    return { ...base, kind: "locations", locations: snapshot.locations.filter(isLocation) };
  }
  if (snapshot.kind === "hover" && typeof snapshot.text === "string") {
    return { ...base, kind: "hover", text: snapshot.text };
  }
  if (snapshot.kind === "symbols" && Array.isArray(snapshot.symbols)) {
    return { ...base, kind: "symbols", symbols: snapshot.symbols.filter(isSymbol) };
  }
  if (snapshot.kind === "diagnostics" && Array.isArray(snapshot.diagnostics)) {
    return { ...base, kind: "diagnostics", diagnostics: snapshot.diagnostics.filter(isDiagnostic) };
  }
  if (snapshot.kind === "server-status" && Array.isArray(snapshot.servers)) {
    return { ...base, kind: "server-status", servers: snapshot.servers.filter(isServer) };
  }
  if (snapshot.kind === "message" && typeof snapshot.message === "string") {
    return { ...base, kind: "message", message: snapshot.message, tone: toneFor(details.status) };
  }
  return undefined;
}

export function toolStatus(status: string): ViewModelBase["toolStatus"] {
  if (status === "pending") return "pending";
  if (status === "ok") return "success";
  if (status === "error" || status === "denied") return "error";
  if (status === "cancelled" || status === "timeout" || status === "stale" || status === "unsupported" || status === "unavailable" || status === "partial") {
    return "unknown";
  }
  return "unknown";
}

function statusNotice(status: string): string | undefined {
  if (status === "ok" || status === "pending") return undefined;
  return `status: ${status}`;
}

function toneFor(status: string): "muted" | "warning" | "error" {
  if (status === "error" || status === "denied") return "error";
  if (status === "ok") return "muted";
  return "warning";
}

function isLocation(value: unknown): value is LspLocationLike {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.line === "number" &&
    typeof value.column === "number"
  );
}

function isSymbol(value: unknown): value is LspSymbolLike {
  if (!isRecord(value)) return false;
  if (typeof value.name !== "string" || typeof value.kind !== "string") return false;
  return isLocation(value);
}

function isDiagnostic(value: unknown): value is LspDiagnosticLike {
  if (!isRecord(value)) return false;
  if (typeof value.message !== "string" || typeof value.severity !== "string") return false;
  if (!["error", "warning", "info", "hint", "diagnostic"].includes(value.severity)) return false;
  return isLocation(value);
}

function isServer(value: unknown): value is { label: string; state: string } {
  return isRecord(value) && typeof value.label === "string" && typeof value.state === "string";
}

export function summarizeDetails(details: DetailsV1): string {
  const view = toLspViewModel(details);
  return view === undefined ? "lsp" : view.title;
}
