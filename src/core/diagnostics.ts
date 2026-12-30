import { ProtocolError } from "../protocol/client.js";
import { isRecord } from "./guards.js";

export interface Range {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface LspDiagnostic {
  range: Range;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
  [key: string]: unknown;
}

export type Freshness = "fresh" | "stale" | "unverified" | "pending";

export interface DiagnosticRecord {
  uri: string;
  generation: number;
  version: number | undefined;
  hash: string | undefined;
  diagnostics: readonly LspDiagnostic[];
  freshness: Freshness;
  source: "push" | "pull";
  resultId: string | undefined;
  receivedAt: number;
  truncated: boolean;
  dropped: number;
  invalid: number;
  bytes: number;
}

export interface DiagnosticLimits {
  maxUris: number;
  maxBytes: number;
  maxPerUri: number;
  maxBytesPerUri: number;
}

export const DEFAULT_DIAGNOSTIC_LIMITS: DiagnosticLimits = {
  maxUris: 64,
  maxBytes: 4 * 1024 * 1024,
  maxPerUri: 200,
  maxBytesPerUri: 64 * 1024,
};

export interface PushParams {
  uri: string;
  diagnostics: unknown;
  version?: unknown;
}

export function parsePushParams(value: unknown): PushParams | undefined {
  if (!isRecord(value) || typeof value.uri !== "string" || !Array.isArray(value.diagnostics)) return undefined;
  return { uri: value.uri, diagnostics: value.diagnostics, version: value.version };
}

export interface TrackingInfo {
  version: number;
  hash: string;
}

export interface DiagnosticClient {
  request<R>(
    method: string,
    params: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal | undefined },
  ): Promise<R>;
}

export interface DiagnosticStoreOptions {
  client: DiagnosticClient;
  generation: number;
  capabilities: Record<string, unknown>;
  limits?: Partial<DiagnosticLimits>;
  isTracked: (uri: string) => TrackingInfo | undefined;
  now?: () => number;
}

export type PushOutcome =
  | { accepted: true; freshness: Freshness }
  | { accepted: false; reason: string };

export interface PullRequest {
  uri: string;
  version: number;
  hash: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

export type PullOutcome =
  | { ok: true; record: DiagnosticRecord; unchanged: boolean }
  | { ok: false; status: "unsupported" | "timeout" | "cancelled" | "error" | "protocol"; message: string };

interface CachedResultId {
  resultId: string;
  uri: string;
  version: number;
  hash: string;
}

const PULL_UNCHANGED_RETRY_REASON = "resultId cache mismatch";

export class DiagnosticStore {
  private readonly client: DiagnosticClient;
  private readonly generation: number;
  private readonly limits: DiagnosticLimits;
  private readonly isTracked: (uri: string) => TrackingInfo | undefined;
  private readonly now: () => number;
  private readonly pullProvider: Record<string, unknown> | undefined;
  private readonly records = new Map<string, DiagnosticRecord>();
  private readonly resultIds = new Map<string, CachedResultId>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private totalBytes = 0;

  constructor(options: DiagnosticStoreOptions) {
    this.client = options.client;
    this.generation = options.generation;
    this.limits = { ...DEFAULT_DIAGNOSTIC_LIMITS, ...options.limits };
    this.isTracked = options.isTracked;
    this.now = options.now ?? Date.now;
    const provider = options.capabilities.diagnosticProvider;
    this.pullProvider = typeof provider === "object" && provider !== null ? (provider as Record<string, unknown>) : undefined;
  }

  get supportsPull(): boolean {
    return this.pullProvider !== undefined;
  }

  get(uri: string): DiagnosticRecord | undefined {
    return this.records.get(uri);
  }

  /** 等待首次 push 结果；超时返回 undefined，不把超时当作 clean。 */
  async waitForRecord(uri: string, timeoutMs: number, signal?: AbortSignal): Promise<DiagnosticRecord | undefined> {
    const existing = this.records.get(uri);
    if (existing !== undefined) return existing;
    const { promise, resolve } = Promise.withResolvers<DiagnosticRecord | undefined>();
    const done = (): void => {
      cleanup();
      resolve(this.records.get(uri));
    };
    const onAbort = (): void => {
      cleanup();
      resolve(undefined);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(undefined);
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const set = this.waiters.get(uri);
      set?.delete(done);
      if (set?.size === 0) this.waiters.delete(uri);
    };
    const set = this.waiters.get(uri) ?? new Set<() => void>();
    set.add(done);
    this.waiters.set(uri, set);
    signal?.addEventListener("abort", onAbort, { once: true });
    return promise;
  }

  markPending(uri: string): void {
    const existing = this.records.get(uri);
    if (existing === undefined) return;
    this.records.set(uri, { ...existing, freshness: "pending" });
  }

  invalidate(uri: string): void {
    const existing = this.records.get(uri);
    if (existing === undefined) return;
    this.totalBytes -= existing.bytes;
    this.records.delete(uri);
    this.resultIds.delete(uri);
  }

  clear(): void {
    this.records.clear();
    this.resultIds.clear();
    this.totalBytes = 0;
  }

  acceptPush(params: PushParams): PushOutcome {
    const tracked = this.isTracked(params.uri);
    if (tracked === undefined) return { accepted: false, reason: "uri is not tracked" };
    if (!Array.isArray(params.diagnostics)) return { accepted: false, reason: "diagnostics is not an array" };
    const version = params.version;
    if (typeof version === "number") {
      if (version < tracked.version) return { accepted: false, reason: "stale version" };
      if (version > tracked.version) return { accepted: false, reason: "future version" };
    }
    const parsed = parseDiagnostics(params.diagnostics);
    const freshness: Freshness = typeof version === "number" && version === tracked.version ? "fresh" : "unverified";
    const existing = this.records.get(params.uri);
    if (freshness === "unverified" && existing?.freshness === "fresh") {
      return { accepted: false, reason: "unverified result does not overwrite fresh" };
    }
    this.store(params.uri, parsed.valid, freshness, "push", undefined, tracked.version, tracked.hash, parsed.invalid);
    this.resultIds.delete(params.uri);
    return { accepted: true, freshness };
  }

  async pull(request: PullRequest): Promise<PullOutcome> {
    if (this.pullProvider === undefined) {
      return { ok: false, status: "unsupported", message: "server has no diagnostic provider" };
    }
    const deadline = this.now() + request.timeoutMs;
    const cached = this.resultIds.get(request.uri);
    const current = this.records.get(request.uri);
    const canReuse =
      cached !== undefined &&
      current !== undefined &&
      current.source === "pull" &&
      current.freshness === "fresh" &&
      !current.truncated &&
      current.invalid === 0 &&
      current.resultId === cached.resultId &&
      cached.version === request.version &&
      cached.hash === request.hash &&
      current.version === request.version &&
      current.hash === request.hash;
    const first = await this.requestPull(
      request,
      canReuse ? cached?.resultId : undefined,
      deadline,
    );
    if (!first.ok) return first;
    if (first.kind === "unchanged") {
      if (!canReuse) return { ok: false, status: "protocol", message: PULL_UNCHANGED_RETRY_REASON };
      const record = this.records.get(request.uri);
      if (
        record === undefined ||
        record !== current ||
        record.version !== request.version ||
        record.hash !== request.hash
      ) {
        const retried = await this.requestPull(request, undefined, deadline);
        if (!retried.ok) return retried;
        if (retried.kind === "unchanged") {
          return { ok: false, status: "protocol", message: PULL_UNCHANGED_RETRY_REASON };
        }
        return this.commitPull(request, retried.items, retried.resultId);
      }
      return { ok: true, record: { ...record, freshness: "fresh" }, unchanged: true };
    }
    return this.commitPull(request, first.items, first.resultId);
  }

  private async requestPull(
    request: PullRequest,
    previousResultId: string | undefined,
    deadline: number,
  ): Promise<
    | { ok: true; kind: "full"; items: unknown[]; resultId: string | undefined }
    | { ok: true; kind: "unchanged" }
    | { ok: false; status: "timeout" | "cancelled" | "error" | "protocol"; message: string }
  > {
    const remaining = deadline - this.now();
    if (remaining <= 0) {
      return { ok: false, status: "timeout", message: "diagnostic pull timed out" };
    }
    try {
      const response = await this.client.request<unknown>(
        "textDocument/diagnostic",
        {
          textDocument: { uri: request.uri },
          ...(previousResultId === undefined ? {} : { previousResultId }),
        },
        { timeoutMs: remaining, signal: request.signal },
      );
      if (!isRecord(response)) return { ok: false, status: "protocol", message: "invalid diagnostic response" };
      const kind = response.kind;
      if (kind === "unchanged") return { ok: true, kind: "unchanged" };
      if (kind !== "full" || !Array.isArray(response.items)) {
        return { ok: false, status: "protocol", message: "invalid diagnostic report" };
      }
      const resultId = typeof response.resultId === "string" ? response.resultId : undefined;
      return { ok: true, kind: "full", items: response.items, resultId };
    } catch (error) {
      if (error instanceof ProtocolError) {
        if (error.code === "E_TIMEOUT") return { ok: false, status: "timeout", message: error.message };
        if (error.code === "E_CANCELLED") return { ok: false, status: "cancelled", message: error.message };
      }
      return { ok: false, status: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private commitPull(request: PullRequest, items: unknown[], resultId: string | undefined): PullOutcome {
    const parsed = parseDiagnostics(items);
    this.store(request.uri, parsed.valid, "fresh", "pull", resultId, request.version, request.hash, parsed.invalid);
    const record = this.records.get(request.uri);
    if (record === undefined) return { ok: false, status: "error", message: "diagnostic record missing" };
    if (resultId !== undefined && !record.truncated && record.invalid === 0) {
      this.resultIds.set(request.uri, { resultId, uri: request.uri, version: request.version, hash: request.hash });
    } else {
      this.resultIds.delete(request.uri);
    }
    return { ok: true, record, unchanged: false };
  }

  private store(
    uri: string,
    diagnostics: LspDiagnostic[],
    freshness: Freshness,
    source: "push" | "pull",
    resultId: string | undefined,
    version: number,
    hash: string,
    invalid = 0,
  ): void {
    const previous = this.records.get(uri);
    if (previous !== undefined) this.totalBytes -= previous.bytes;
    const limited = limitDiagnostics(diagnostics, this.limits);
    const bytes = Buffer.byteLength(JSON.stringify(limited.diagnostics), "utf8");
    this.records.set(uri, {
      uri,
      generation: this.generation,
      version,
      hash,
      diagnostics: limited.diagnostics,
      freshness,
      source,
      resultId,
      receivedAt: this.now(),
      truncated: limited.truncated,
      dropped: limited.dropped,
      invalid,
      bytes,
    });
    this.totalBytes += bytes;
    this.enforceLimits();
    const waiters = this.waiters.get(uri);
    if (waiters !== undefined) {
      for (const resolve of waiters) resolve();
      this.waiters.delete(uri);
    }
  }

  private enforceLimits(): void {
    while (this.records.size > this.limits.maxUris || this.totalBytes > this.limits.maxBytes) {
      const oldest = [...this.records.values()].sort((a, b) => a.receivedAt - b.receivedAt)[0];
      if (oldest === undefined) return;
      this.totalBytes -= oldest.bytes;
      this.records.delete(oldest.uri);
      this.resultIds.delete(oldest.uri);
    }
  }
}

interface LimitedDiagnostics {
  diagnostics: LspDiagnostic[];
  truncated: boolean;
  dropped: number;
}

function limitDiagnostics(diagnostics: LspDiagnostic[], limits: DiagnosticLimits): LimitedDiagnostics {
  const byCount = diagnostics.slice(0, limits.maxPerUri);
  let bytes = 0;
  const result: LspDiagnostic[] = [];
  for (const diagnostic of byCount) {
    const size = Buffer.byteLength(JSON.stringify(diagnostic), "utf8");
    if (bytes + size > limits.maxBytesPerUri) break;
    bytes += size;
    result.push(diagnostic);
  }
  return {
    diagnostics: result,
    truncated: result.length < diagnostics.length,
    dropped: diagnostics.length - result.length,
  };
}

function parseDiagnostics(items: unknown[]): { valid: LspDiagnostic[]; invalid: number } {
  const valid: LspDiagnostic[] = [];
  let invalid = 0;
  for (const item of items) {
    if (isDiagnostic(item)) valid.push(item);
    else invalid += 1;
  }
  return { valid, invalid };
}

export function isDiagnostic(value: unknown): value is LspDiagnostic {
  if (!isRecord(value)) return false;
  if (typeof value.message !== "string") return false;
  return isRange(value.range);
}

function isRange(value: unknown): value is Range {
  if (!isRecord(value)) return false;
  return isPosition(value.start) && isPosition(value.end);
}

function isPosition(value: unknown): value is { line: number; character: number } {
  return (
    isRecord(value) &&
    typeof value.line === "number" &&
    typeof value.character === "number" &&
    Number.isInteger(value.line) &&
    Number.isInteger(value.character)
  );
}
