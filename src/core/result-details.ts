import type { QueryAction, QueryResponse, Status } from "./query.js";
import { boundText } from "./result.js";

export const DETAILS_VERSION = 1 as const;
export const DETAILS_MAX_BYTES = 12 * 1024;
export const DETAILS_MAX_MESSAGE_BYTES = 1024;
export const DETAILS_MAX_RECORDS = 100;
export const DETAILS_MAX_DEPTH = 8;

export interface LocationRecord {
  path: string;
  line: number;
  column: number;
  external?: boolean;
}

export interface SymbolRecord {
  name: string;
  kind: string;
  path: string;
  line: number;
  column: number;
  depth?: number;
}

export interface DiagnosticRecordView {
  path: string;
  line: number;
  column: number;
  severity: string;
  code?: string;
  message: string;
  freshness?: string;
}

export interface ServerStatusRecord {
  label: string;
  state: string;
}

export type DetailsSnapshot =
  | { kind: "locations"; locations: LocationRecord[] }
  | { kind: "hover"; text: string }
  | { kind: "symbols"; symbols: SymbolRecord[] }
  | { kind: "diagnostics"; diagnostics: DiagnosticRecordView[]; freshness?: string }
  | { kind: "server-status"; servers: ServerStatusRecord[] }
  | { kind: "message"; message: string };

export interface DetailsV1 {
  kind: "pi-lsp";
  version: 1;
  action: QueryAction;
  status: Status;
  elapsedMs?: number;
  ui?: "auto" | "text";
  snapshot: DetailsSnapshot;
  truncation?: { truncated: boolean; shown?: number; total?: number; unknownTotal?: boolean };
}

const LOCATION_ACTIONS: ReadonlySet<QueryAction> = new Set([
  "definition",
  "type_definition",
  "implementation",
  "references",
]);

export function buildPendingDetails(action: QueryAction, message = "query in progress"): DetailsV1 {
  return {
    kind: "pi-lsp",
    version: DETAILS_VERSION,
    action,
    status: "pending",
    snapshot: { kind: "message", message: clip(message, DETAILS_MAX_MESSAGE_BYTES) },
  };
}

/** 从有界业务结果构造纯 JSON 快照；不包含协议对象、句柄或全量响应。 */
export function buildDetails(
  response: QueryResponse,
  action: QueryAction,
  elapsedMs: number | undefined,
  ui?: "auto" | "text",
): DetailsV1 {
  const items = (response.items ?? []).slice(0, DETAILS_MAX_RECORDS);
  const messageSnapshot = (extra: readonly string[] = []): DetailsSnapshot => {
    const base = response.content.length > 0 ? response.content : "(no results)";
    const parts = [base];
    for (const part of extra) {
      if (part.length > 0 && !parts.includes(part)) parts.push(part);
    }
    return { kind: "message", message: clip(parts.join("; "), DETAILS_MAX_MESSAGE_BYTES) };
  };
  let snapshot: DetailsSnapshot;
  if (action === "hover") {
    snapshot = { kind: "hover", text: clip(response.content, DETAILS_MAX_MESSAGE_BYTES) };
  } else if (action === "diagnostics") {
    snapshot =
      items.length === 0
        ? messageSnapshot([
            ...(response.freshness === undefined || response.freshness === "fresh"
              ? []
              : [`diagnostics are ${response.freshness}`]),
            ...(response.warnings ?? []),
          ])
        : {
            kind: "diagnostics",
            diagnostics: items.slice(0, DETAILS_MAX_RECORDS).map((item) => ({
              path: item.path,
              line: item.line,
              column: item.column,
              severity: item.severity ?? "diagnostic",
              ...(item.code === undefined ? {} : { code: item.code }),
              message: clip(item.message ?? item.text, DETAILS_MAX_MESSAGE_BYTES),
              ...(item.freshness === undefined ? {} : { freshness: item.freshness }),
            })),
            ...(response.freshness === undefined ? {} : { freshness: response.freshness }),
          };
  } else if (action === "document_symbols" || action === "workspace_symbols") {
    snapshot =
      items.length === 0
        ? messageSnapshot()
        : {
            kind: "symbols",
            symbols: items.map((item) => ({
              name: clip(item.name ?? item.path, 256),
              kind: item.kind ?? "symbol",
              path: item.path,
              line: item.line,
              column: item.column,
              ...(item.depth === undefined ? {} : { depth: Math.min(item.depth, DETAILS_MAX_DEPTH) }),
            })),
          };
  } else if (action === "status") {
    const servers = response.servers ?? [];
    snapshot =
      servers.length === 0
        ? messageSnapshot()
        : { kind: "server-status", servers: servers.map((server) => ({ ...server })) };
  } else if (LOCATION_ACTIONS.has(action)) {
    snapshot =
      items.length === 0
        ? messageSnapshot()
        : {
            kind: "locations",
            locations: items.map((item) => ({
              path: item.path,
              line: item.line,
              column: item.column,
              ...(item.external === true ? { external: true } : {}),
            })),
          };
  } else {
    snapshot = messageSnapshot();
  }
  const details: DetailsV1 = {
    kind: "pi-lsp",
    version: DETAILS_VERSION,
    action,
    status: response.status,
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
    ...(ui === undefined ? {} : { ui }),
    snapshot,
  };
  const rawCount = response.items?.length ?? 0;
  if (response.truncated === true || rawCount > DETAILS_MAX_RECORDS || response.nextCursor !== undefined) {
    details.truncation = {
      truncated: true,
      shown: recordCount(snapshot),
      unknownTotal: true,
    };
  }
  return boundDetails(details);
}

/** 强制 12 KiB 上限：先裁记录，再裁可选字段，最后退化为 message。 */
export function boundDetails(details: DetailsV1, maxBytes = DETAILS_MAX_BYTES): DetailsV1 {
  let current = details;
  while (bytes(current) > maxBytes) {
    const snapshot = current.snapshot;
    const before = recordCount(snapshot);
    if (before > 0) {
      current = {
        ...current,
        snapshot: dropLast(snapshot),
        truncation: { truncated: true, shown: Math.max(0, recordCount(dropLast(snapshot))) },
      };
      continue;
    }
    if (snapshot.kind !== "message") {
      current = {
        ...current,
        snapshot: { kind: "message", message: clip("result truncated", DETAILS_MAX_MESSAGE_BYTES) },
        truncation: { truncated: true, shown: 0, unknownTotal: true },
      };
      continue;
    }
    if (bytes(current) > maxBytes) {
      return {
        kind: "pi-lsp",
        version: 1,
        action: current.action,
        status: current.status,
        snapshot: { kind: "message", message: "result truncated" },
        truncation: { truncated: true, shown: 0, unknownTotal: true },
      };
    }
  }
  return current;
}

function dropLast(snapshot: DetailsSnapshot): DetailsSnapshot {
  switch (snapshot.kind) {
    case "locations":
      return { ...snapshot, locations: snapshot.locations.slice(0, -1) };
    case "symbols":
      return { ...snapshot, symbols: snapshot.symbols.slice(0, -1) };
    case "diagnostics":
      return { ...snapshot, diagnostics: snapshot.diagnostics.slice(0, -1) };
    case "server-status":
      return { ...snapshot, servers: snapshot.servers.slice(0, -1) };
    default:
      return snapshot;
  }
}

function recordCount(snapshot: DetailsSnapshot): number {
  switch (snapshot.kind) {
    case "locations":
      return snapshot.locations.length;
    case "symbols":
      return snapshot.symbols.length;
    case "diagnostics":
      return snapshot.diagnostics.length;
    case "server-status":
      return snapshot.servers.length;
    default:
      return 0;
  }
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function clip(text: string, maxBytes: number): string {
  return boundText(text, maxBytes).text;
}
