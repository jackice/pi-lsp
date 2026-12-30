import { randomBytes } from "node:crypto";

export const HARD_OUTPUT_BYTES = 12 * 1024;
export const SOFT_OUTPUT_BYTES = 6 * 1024;
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
export const MAX_SNAPSHOTS = 20;
export const SNAPSHOT_TTL_MS = 120_000;

export interface CursorBinding {
  ownerId: string;
  worktreeRoot: string;
  action: string;
  generation: number;
  inputHash: string | undefined;
  inputPath?: string;
  serverKey?: string;
  targetHashes?: Record<string, string>;
  warnings?: readonly string[];
  freshness?: string;
  status?: string;
  truncated?: boolean;
  language?: string;
}

export interface SnapshotEntry {
  cursor: string;
  binding: CursorBinding;
  items: readonly string[];
  records: readonly unknown[];
  offset: number;
  createdAt: number;
  lastUsedAt: number;
}

export interface Pagination {
  cursor: string | undefined;
  truncated: boolean;
}

export interface PageResult {
  status: "ok" | "stale" | "denied" | "cancelled";
  items: string[];
  records: readonly unknown[];
  nextCursor?: string;
  truncated: boolean;
}

export interface PagerOptions {
  now?: () => number;
  ttlMs?: number;
  maxSnapshots?: number;
  maxSnapshotBytes?: number;
}

/** 会话内不可预测游标；不参与模型可见内容。 */
export class SnapshotPager {
  private readonly entries = new Map<string, SnapshotEntry>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxSnapshots: number;
  private readonly maxSnapshotBytes: number;

  constructor(options: PagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? SNAPSHOT_TTL_MS;
    this.maxSnapshots = options.maxSnapshots ?? MAX_SNAPSHOTS;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? MAX_SNAPSHOT_BYTES;
  }

  create(
    binding: CursorBinding,
    items: readonly string[],
    offset: number,
    records: readonly unknown[] = [],
  ): Pagination | "too_large" {
    const bytes = Buffer.byteLength(JSON.stringify({ binding, items, records }), "utf8");
    if (bytes > this.maxSnapshotBytes) return "too_large";
    this.prune();
    while (this.entries.size >= this.maxSnapshots) {
      const oldest = [...this.entries.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (oldest === undefined) break;
      this.entries.delete(oldest.cursor);
    }
    const cursor = randomBytes(18).toString("base64url");
    const now = this.now();
    this.entries.set(cursor, {
      cursor,
      binding,
      items,
      records,
      offset,
      createdAt: now,
      lastUsedAt: now,
    });
    return { cursor, truncated: true };
  }

  peek(cursor: string): CursorBinding | undefined {
    return this.entries.get(cursor)?.binding;
  }

  annotate(
    cursor: string,
    patch: Partial<Pick<CursorBinding, "warnings" | "freshness" | "status" | "truncated">>,
  ): void {
    const entry = this.entries.get(cursor);
    if (entry === undefined) return;
    entry.binding = { ...entry.binding, ...patch };
  }

  page(
    cursor: string,
    expected: Pick<CursorBinding, "ownerId" | "worktreeRoot">,
    limit: number,
    stillValid: () => boolean = () => true,
    maxBytes = Number.POSITIVE_INFINITY,
  ): PageResult {
    const entry = this.entries.get(cursor);
    if (entry === undefined) return { status: "stale", items: [], records: [], truncated: false };
    if (entry.binding.ownerId !== expected.ownerId) return { status: "denied", items: [], records: [], truncated: false };
    if (entry.binding.worktreeRoot !== expected.worktreeRoot) {
      return { status: "stale", items: [], records: [], truncated: false };
    }
    if (this.now() - entry.createdAt > this.ttlMs) {
      this.entries.delete(cursor);
      return { status: "stale", items: [], records: [], truncated: false };
    }
    if (!stillValid()) return { status: "stale", items: [], records: [], truncated: false };
    const recordStart = entry.offset;
    const window = entry.items.slice(entry.offset, entry.offset + limit);
    const items: string[] = [];
    let used = 0;
    for (const item of window) {
      const size = Buffer.byteLength(item, "utf8") + 1;
      if (items.length > 0 && used + size > maxBytes) break;
      items.push(item);
      used += size;
    }
    const nextOffset = entry.offset + items.length;
    const hasMore = nextOffset < entry.items.length;
    const truncated = hasMore || entry.binding.truncated === true;
    if (hasMore) {
      entry.offset = nextOffset;
      entry.lastUsedAt = this.now();
    } else {
      this.entries.delete(cursor);
    }
    return {
      status: "ok",
      items,
      records: entry.records.slice(recordStart, nextOffset),
      ...(hasMore ? { nextCursor: cursor } : {}),
      truncated,
    };
  }

  drop(cursor: string): void {
    this.entries.delete(cursor);
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [cursor, entry] of this.entries) {
      if (now - entry.createdAt > this.ttlMs) this.entries.delete(cursor);
    }
  }
}

export interface BoundedText {
  text: string;
  truncated: boolean;
}

/** 按 UTF-8 字节上限从尾部裁剪，保留首行与截断标记，避免切裂代理对。 */
export function boundText(text: string, maxBytes: number): BoundedText {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { text, truncated: false };
  const marker = "\n[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  let used = 0;
  let end = 0;
  for (const codePoint of text) {
    const size = Buffer.byteLength(codePoint, "utf8");
    if (used + size > budget) break;
    used += size;
    end += codePoint.length;
  }
  return { text: `${text.slice(0, end)}${marker}`, truncated: true };
}

export function boundLines(items: readonly string[], limit: number, maxBytes: number): BoundedText & { shown: number } {
  const selected = items.slice(0, limit);
  const bounded = boundText(selected.join("\n"), maxBytes);
  const shown = bounded.truncated
    ? Math.max(1, bounded.text.split("\n").length - 1)
    : selected.length;
  return { ...bounded, shown };
}
