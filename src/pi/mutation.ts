import { isRecord } from "../core/guards.js";

export interface ToolResultLike {
  toolName: string;
  input: Record<string, unknown>;
  details: unknown;
  isError: boolean;
}

/** 只从已验证的结构化契约提取真实写入路径；不解析渲染文本。 */
export function extractChangedPaths(event: ToolResultLike): string[] {
  if (event.isError) return [];
  if (event.toolName === "edit" || event.toolName === "write") {
    const path = readString(event.input, "path") ?? readString(event.input, "file_path");
    return path === undefined ? [] : [path];
  }
  if (event.toolName !== "hashline") return [];
  const details = event.details;
  if (!isRecord(details) || details.version !== 1) return [];
  if (details.truncated === true) return [];
  if (!Array.isArray(details.files)) return [];
  const paths = new Set<string>();
  for (const file of details.files) {
    if (!isRecord(file)) continue;
    if (file.status !== "success") continue;
    if (file.truncated === true) return [];
    const operation = file.operation;
    if (operation === "noop" || operation === "unknown") continue;
    if (operation !== "create" && operation !== "update" && operation !== "delete" && operation !== "move") continue;
    const path = readString(file, "path");
    if (path !== undefined) paths.add(path);
    if (operation === "move") {
      const source = readString(file, "sourcePath");
      if (source !== undefined) paths.add(source);
    }
  }
  return [...paths];
}

export interface BatchOptions {
  debounceMs?: number;
  deadlineMs?: number;
  maxFiles?: number;
}

interface PendingBatch {
  paths: Set<string>;
  startedAt: number;
  flushAt: number;
  deadlineAt: number;
  promise: Promise<string | undefined>;
  resolve: (value: string | undefined) => void;
  timer: NodeJS.Timeout | undefined;
  deadlineTimer: NodeJS.Timeout | undefined;
  settled: boolean;
}

interface ActiveBatch {
  batch: PendingBatch;
  controller: AbortController;
}

export type Inspector = (paths: string[], signal: AbortSignal) => Promise<string | undefined>;

/** 同批并发 hook 共享一个 300ms 收集窗口和首个结果起算的 1s 绝对期限。 */
export class MutationBatcher {
  private readonly inspector: Inspector;
  private readonly debounceMs: number;
  private readonly deadlineMs: number;
  private readonly maxFiles: number;
  private pending: PendingBatch | undefined;
  private active: ActiveBatch | undefined;
  private disposed = false;

  constructor(inspector: Inspector, options: BatchOptions = {}) {
    this.inspector = inspector;
    this.debounceMs = options.debounceMs ?? 300;
    this.deadlineMs = options.deadlineMs ?? 1_000;
    this.maxFiles = options.maxFiles ?? 10;
  }

  /** 首个调用返回本批可等待的附加文本；后续调用返回 undefined，不阻塞其他结果。 */
  register(paths: readonly string[]): Promise<string | undefined> | undefined {
    if (this.disposed || paths.length === 0) return undefined;
    if (this.pending === undefined) {
      const deferred = Promise.withResolvers<string | undefined>();
      const startedAt = Date.now();
      const batch: PendingBatch = {
        paths: new Set(paths),
        startedAt,
        flushAt: startedAt + this.debounceMs,
        deadlineAt: startedAt + this.deadlineMs,
        promise: deferred.promise,
        resolve: deferred.resolve,
        timer: undefined,
        deadlineTimer: undefined,
        settled: false,
      };
      const timer = setTimeout(() => this.startPending(), this.debounceMs);
      timer.unref();
      batch.timer = timer;
      const deadlineTimer = setTimeout(() => this.onDeadline(batch), this.deadlineMs);
      deadlineTimer.unref();
      batch.deadlineTimer = deadlineTimer;
      this.pending = batch;
      return deferred.promise;
    }
    for (const path of paths) this.pending.paths.add(path);
    const remaining = this.pending.deadlineAt - Date.now();
    if (remaining <= this.debounceMs && this.pending.deadlineAt < this.pending.flushAt) {
      this.pending.flushAt = this.pending.deadlineAt;
      if (this.pending.timer !== undefined) clearTimeout(this.pending.timer);
      const timer = setTimeout(() => this.startPending(), Math.max(0, remaining));
      timer.unref();
      this.pending.timer = timer;
    }
    return undefined;
  }

  async flush(): Promise<void> {
    this.startPending();
  }

  private startPending(): void {
    if (this.disposed) return;
    const batch = this.pending;
    if (batch === undefined) return;
    if (Date.now() < batch.flushAt) return;
    if (this.active !== undefined) return;
    this.pending = undefined;
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    this.runBatch(batch);
  }

  private runBatch(batch: PendingBatch): void {
    const controller = new AbortController();
    const active: ActiveBatch = { batch, controller };
    this.active = active;
    const paths = [...batch.paths].slice(0, this.maxFiles);
    void (async () => {
      let text: string | undefined;
      try {
        text = await this.inspector(paths, controller.signal);
      } catch {
        text = undefined;
      }
      if (!controller.signal.aborted) settleBatch(batch, text);
      if (this.active === active) this.active = undefined;
      this.startPending();
    })();
  }

  private onDeadline(batch: PendingBatch): void {
    if (batch.settled) return;
    if (this.pending === batch) {
      this.pending = undefined;
      settleBatch(batch, undefined);
      return;
    }
    if (this.active?.batch === batch) {
      this.active.controller.abort();
      settleBatch(batch, undefined);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.pending !== undefined) {
      const pending = this.pending;
      this.pending = undefined;
      settleBatch(pending, undefined);
    }
    if (this.active !== undefined) {
      this.active.controller.abort();
      settleBatch(this.active.batch, undefined);
    }
  }
}

function settleBatch(batch: PendingBatch, text: string | undefined): void {
  if (batch.settled) return;
  batch.settled = true;
  if (batch.timer !== undefined) {
    clearTimeout(batch.timer);
    batch.timer = undefined;
  }
  if (batch.deadlineTimer !== undefined) {
    clearTimeout(batch.deadlineTimer);
    batch.deadlineTimer = undefined;
  }
  batch.resolve(text);
}

function readString(value: Record<string, unknown>, key: string): string | undefined {
  const property = value[key];
  return typeof property === "string" ? property : undefined;
}
