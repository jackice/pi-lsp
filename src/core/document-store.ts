import { Buffer } from "node:buffer";
import type { FileSnapshot } from "./document-io.js";
import { fullDocumentRange, normalizeSync, type SyncCapability } from "./sync.js";

export interface NotifyClient {
  notify(method: string, params: unknown, timeoutMs?: number): Promise<void>;
}

export interface DocumentStoreOptions {
  client: NotifyClient;
  generation: number;
  capabilities: Record<string, unknown>;
  maxDocuments?: number;
  maxBytes?: number;
  highWaterLimit?: number;
}

export type DocumentStoreErrorCode = "E_BUSY" | "E_UNSUPPORTED" | "E_PROTOCOL";

export interface DocumentStoreError {
  ok: false;
  code: DocumentStoreErrorCode;
  message: string;
}

export interface SyncSuccess {
  ok: true;
  synced: boolean;
  version: number;
  didOpen: boolean;
}

export type SyncResult = SyncSuccess | DocumentStoreError;

interface TrackedDocument {
  uri: string;
  path: string;
  hash: string;
  text: string;
  version: number;
  didOpen: boolean;
  bytes: number;
  lastUsedAt: number;
}

const DEFAULT_MAX_DOCUMENTS = 64;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_HIGH_WATER_LIMIT = 4096;

export class DocumentStore {
  private readonly client: NotifyClient;
  private readonly sync: SyncCapability;
  private readonly maxDocuments: number;
  private readonly maxBytes: number;
  private readonly highWaterLimit: number;
  private readonly documents = new Map<string, TrackedDocument>();
  private readonly versions = new Map<string, number>();
  private readonly desynced = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private readonly inUse = new Map<string, number>();
  private totalBytes = 0;

  constructor(options: DocumentStoreOptions) {
    this.client = options.client;
    this.sync = normalizeSync(options.capabilities);
    this.maxDocuments = options.maxDocuments ?? DEFAULT_MAX_DOCUMENTS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.highWaterLimit = options.highWaterLimit ?? DEFAULT_HIGH_WATER_LIMIT;
  }

  get capability(): SyncCapability {
    return this.sync;
  }

  current(uri: string): { text: string; hash: string; version: number; didOpen: boolean } | undefined {
    const doc = this.documents.get(uri);
    if (doc === undefined) return undefined;
    return { text: doc.text, hash: doc.hash, version: doc.version, didOpen: doc.didOpen };
  }

  acquire(uri: string): () => void {
    this.inUse.set(uri, (this.inUse.get(uri) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.inUse.get(uri) ?? 1) - 1;
      if (next <= 0) this.inUse.delete(uri);
      else this.inUse.set(uri, next);
    };
  }

  async syncSnapshot(snapshot: FileSnapshot, deadline?: number): Promise<SyncResult> {
    return this.enqueue(() => this.syncLocked(snapshot, deadline));
  }

  async close(uri: string): Promise<void> {
    await this.enqueue(() => this.closeLocked(uri));
  }

  async closeAll(): Promise<void> {
    await this.enqueue(async () => {
      for (const uri of Array.from(this.documents.keys())) {
        await this.closeLocked(uri);
      }
    });
  }

  async invalidate(uri: string): Promise<void> {
    await this.close(uri);
  }

  trackedUris(): string[] {
    return [...this.documents.keys()];
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async syncLocked(snapshot: FileSnapshot, deadline?: number): Promise<SyncResult> {
    let existing = this.documents.get(snapshot.uri);
    if (this.desynced.has(snapshot.uri)) {
      const closeFailure = await this.sendTextDocument(
        snapshot.uri,
        "textDocument/didClose",
        { textDocument: { uri: snapshot.uri } },
        deadline,
      );
      if (closeFailure !== undefined) return closeFailure;
      this.desynced.delete(snapshot.uri);
      if (existing !== undefined) {
        this.totalBytes -= existing.bytes;
        this.documents.delete(snapshot.uri);
        existing = undefined;
      }
    }
    if (existing !== undefined && existing.hash === snapshot.hash && existing.didOpen === this.sync.openClose) {
      existing.lastUsedAt = Date.now();
      return { ok: true, synced: false, version: existing.version, didOpen: existing.didOpen };
    }
    if (existing === undefined && !this.versions.has(snapshot.uri) && this.versions.size >= this.highWaterLimit) {
      return { ok: false, code: "E_BUSY", message: "document version ledger is full" };
    }
    const incomingBytes = Buffer.byteLength(snapshot.text, "utf8");
    const capacity = await this.ensureCapacity(
      incomingBytes,
      existing?.bytes ?? 0,
      existing === undefined,
      snapshot.uri,
      deadline,
    );
    if (!capacity.ok) return capacity;

    if (!this.sync.openClose) {
      if (this.sync.change !== "none") {
        return {
          ok: false,
          code: "E_UNSUPPORTED",
          message: "server does not support open/close; disk changes cannot be proven",
        };
      }
      const version = existing?.version ?? this.allocateVersion(snapshot.uri);
      this.store(snapshot, version, false, existing);
      return { ok: true, synced: false, version, didOpen: false };
    }

    if (existing === undefined || !existing.didOpen) {
      const version = this.allocateVersion(snapshot.uri);
      const failure = await this.sendTextDocument(
        snapshot.uri,
        "textDocument/didOpen",
        {
          textDocument: { uri: snapshot.uri, languageId: languageIdFor(snapshot.path), version, text: snapshot.text },
        },
        deadline,
      );
      if (failure !== undefined) {
        // 未确认送达的 didOpen 仍可能已在服务端打开，保留容量占用。
        this.store(snapshot, version, true, existing);
        return failure;
      }
      this.store(snapshot, version, true, existing);
      this.desynced.delete(snapshot.uri);
      return { ok: true, synced: true, version, didOpen: true };
    }

    if (this.sync.change === "none") {
      const closeFailure = await this.sendTextDocument(
        snapshot.uri,
        "textDocument/didClose",
        { textDocument: { uri: snapshot.uri } },
        deadline,
      );
      if (closeFailure !== undefined) return closeFailure;
      const version = this.allocateVersion(snapshot.uri);
      const openFailure = await this.sendTextDocument(
        snapshot.uri,
        "textDocument/didOpen",
        {
          textDocument: { uri: snapshot.uri, languageId: languageIdFor(snapshot.path), version, text: snapshot.text },
        },
        deadline,
      );
      if (openFailure !== undefined) {
        this.store(snapshot, version, true, existing);
        return openFailure;
      }
      this.store(snapshot, version, true, existing);
      this.desynced.delete(snapshot.uri);
      return { ok: true, synced: true, version, didOpen: true };
    }

    const version = this.allocateVersion(snapshot.uri);
    const change =
      this.sync.change === "incremental"
        ? { range: fullDocumentRange(existing.text), text: snapshot.text }
        : { text: snapshot.text };
    const failure = await this.sendTextDocument(
      snapshot.uri,
      "textDocument/didChange",
      {
        textDocument: { uri: snapshot.uri, version },
        contentChanges: [change],
      },
      deadline,
    );
    if (failure !== undefined) {
      // 服务端可能已应用新内容，按新旧内容的最大字节保留容量预留。
      this.reserveBytes(snapshot.uri, Math.max(existing.bytes, incomingBytes));
      return failure;
    }
    this.store(snapshot, version, true, existing);
    this.desynced.delete(snapshot.uri);
    return { ok: true, synced: true, version, didOpen: true };
  }

  private async sendTextDocument(
    uri: string,
    method: string,
    params: unknown,
    deadline?: number,
  ): Promise<DocumentStoreError | undefined> {
    const timeoutMs = deadline === undefined ? undefined : deadline - Date.now();
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      this.desynced.add(uri);
      return { ok: false, code: "E_PROTOCOL", message: `document sync timed out (${method})` };
    }
    try {
      await this.client.notify(method, params, timeoutMs);
      return undefined;
    } catch (error) {
      this.desynced.add(uri);
      return documentSyncFailure(method, error);
    }
  }

  private allocateVersion(uri: string): number {
    const next = (this.versions.get(uri) ?? 0) + 1;
    this.versions.set(uri, next);
    return next;
  }

  private reserveBytes(uri: string, bytes: number): void {
    const doc = this.documents.get(uri);
    if (doc === undefined || doc.bytes >= bytes) return;
    this.totalBytes += bytes - doc.bytes;
    this.documents.set(uri, { ...doc, bytes });
  }

  private store(snapshot: FileSnapshot, version: number, didOpen: boolean, previous: TrackedDocument | undefined): void {
    const bytes = Buffer.byteLength(snapshot.text, "utf8");
    if (previous !== undefined) this.totalBytes -= previous.bytes;
    this.totalBytes += bytes;
    this.documents.set(snapshot.uri, {
      uri: snapshot.uri,
      path: snapshot.path,
      hash: snapshot.hash,
      text: snapshot.text,
      version,
      didOpen,
      bytes,
      lastUsedAt: Date.now(),
    });
  }

  private async ensureCapacity(
    incomingBytes: number,
    replacingBytes: number,
    addsDocument: boolean,
    targetUri: string,
    deadline?: number,
  ): Promise<{ ok: true } | DocumentStoreError> {
    if (incomingBytes > this.maxBytes) {
      return { ok: false, code: "E_BUSY", message: "document exceeds the per-server byte budget" };
    }
    while (
      (addsDocument && this.documents.size >= this.maxDocuments) ||
      this.totalBytes - replacingBytes + incomingBytes > this.maxBytes
    ) {
      const victim = [...this.documents.values()]
        .filter((doc) => doc.uri !== targetUri && (this.inUse.get(doc.uri) ?? 0) === 0)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (victim === undefined) {
        return { ok: false, code: "E_BUSY", message: "no evictable document" };
      }
      const failure = await this.closeLocked(victim.uri, true, deadline);
      if (failure !== undefined) return failure;
    }
    return { ok: true };
  }

  private async closeLocked(
    uri: string,
    strict = false,
    deadline?: number,
  ): Promise<DocumentStoreError | undefined> {
    const doc = this.documents.get(uri);
    if (doc === undefined) return undefined;
    if (doc.didOpen && this.sync.openClose) {
      const failure = await this.sendTextDocument(
        uri,
        "textDocument/didClose",
        { textDocument: { uri } },
        deadline,
      );
      if (failure !== undefined) {
        // didClose 失败时远端文档可能仍打开，保留记录与容量占用，等待下次重试。
        return strict ? failure : undefined;
      }
    }
    this.totalBytes -= doc.bytes;
    this.documents.delete(uri);
    this.desynced.delete(uri);
    return undefined;
  }
}

function documentSyncFailure(method: string, error: unknown): DocumentStoreError {
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, code: "E_PROTOCOL", message: `document sync failed (${method}): ${message}` };
}

function languageIdFor(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".py") || lower.endsWith(".pyi")) return "python";
  if (lower.endsWith(".rs")) return "rust";
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return "typescript";
  }
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return "javascript";
  }
  return "plaintext";
}
