import { setTimeout as delay } from "node:timers/promises";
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
  promise: Promise<string | undefined>;
  resolve: (value: string | undefined) => void;
  timer: NodeJS.Timeout;
}

export type Inspector = (paths: string[]) => Promise<string | undefined>;

/** 同批并发 hook 共享一个 300ms 收集窗口和首个结果起算的 1s 绝对期限。 */
export class MutationBatcher {
  private readonly inspector: Inspector;
  private readonly debounceMs: number;
  private readonly deadlineMs: number;
  private readonly maxFiles: number;
  private pending: PendingBatch | undefined;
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
      const timer = setTimeout(() => void this.flush(), this.debounceMs);
      timer.unref();
      this.pending = { paths: new Set(paths), startedAt, promise: deferred.promise, resolve: deferred.resolve, timer };
      return deferred.promise;
    }
    for (const path of paths) this.pending.paths.add(path);
    const remaining = this.pending.startedAt + this.deadlineMs - Date.now();
    if (remaining <= this.debounceMs) {
      clearTimeout(this.pending.timer);
      const timer = setTimeout(() => void this.flush(), Math.max(0, remaining));
      timer.unref();
      this.pending.timer = timer;
    }
    return undefined;
  }

  async flush(): Promise<void> {
    const pending = this.pending;
    if (pending === undefined) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    const paths = [...pending.paths].slice(0, this.maxFiles);
    const remaining = Math.max(0, pending.startedAt + this.deadlineMs - Date.now());
    let text: string | undefined;
    try {
      text = await Promise.race([this.inspector(paths), delay(remaining).then(() => undefined)]);
    } catch {
      text = undefined;
    }
    pending.resolve(text);
  }

  dispose(): void {
    this.disposed = true;
    if (this.pending !== undefined) {
      clearTimeout(this.pending.timer);
      this.pending.resolve(undefined);
      this.pending = undefined;
    }
  }
}

function readString(value: Record<string, unknown>, key: string): string | undefined {
  const property = value[key];
  return typeof property === "string" ? property : undefined;
}
