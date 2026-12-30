import type { Readable, Writable } from "node:stream";
import {
  CancellationTokenSource,
  ErrorCodes,
  NullLogger,
  ResponseError,
  createMessageConnection,
  type Logger,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import { BoundedFrameReader, BoundedFrameWriter, type FrameLimits } from "./frames.js";

export type ProtocolErrorCode = "E_TIMEOUT" | "E_CANCELLED" | "E_SERVER" | "E_DISPOSED" | "E_PROTOCOL";

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  readonly retryable: boolean;

  constructor(code: ProtocolErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.retryable = retryable;
  }
}

export class ProtocolServerError extends ProtocolError {
  readonly serverCode: number;

  constructor(serverCode: number, message: string) {
    super("E_SERVER", message, false);
    this.name = "ProtocolServerError";
    this.serverCode = serverCode;
  }
}

export interface WorkspaceFolderLike {
  uri: string;
  name: string;
}

export interface ProtocolHandlers {
  configuration?: (section: string | undefined, scopeUri: string | undefined) => unknown;
  workspaceFolders?: () => readonly WorkspaceFolderLike[] | null;
  diagnostics?: (params: unknown) => void;
  logMessage?: (type: number, message: string) => void;
  progress?: (token: string | number, value: unknown) => void;
  notification?: (method: string, params: unknown) => void;
}

export interface ProtocolClientOptions {
  handlers?: ProtocolHandlers;
  defaultTimeoutMs?: number;
  frameLimits?: Partial<FrameLimits>;
  logger?: Logger;
}

interface RequestOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_UNANSWERED_REQUESTS = 8;

export class ProtocolClient {
  private readonly connection: MessageConnection;
  private readonly handlers: ProtocolHandlers;
  private readonly defaultTimeoutMs: number;
  private readonly pendingRequests = new Set<(error: ProtocolError) => void>();
  private readonly fatalListeners = new Set<(error: ProtocolError) => void>();
  private readonly unansweredRequests = new Set<symbol>();
  private disposed = false;
  private closed = false;

  private constructor(connection: MessageConnection, options: ProtocolClientOptions) {
    this.connection = connection;
    this.handlers = options.handlers ?? {};
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.registerServerHandlers();
    this.registerNotifications();
    this.connection.onClose(() => {
      this.closed = true;
      this.unansweredRequests.clear();
      this.rejectPending(new ProtocolError("E_PROTOCOL", "connection closed"));
    });
    this.connection.onError(([error]) => this.handleFatal(error));
  }

  static connect(input: Readable, output: Writable, options: ProtocolClientOptions = {}): ProtocolClient {
    const reader = new BoundedFrameReader(input, options.frameLimits ?? {});
    const writer = new BoundedFrameWriter(output, options.frameLimits ?? {});
    const connection = createMessageConnection(reader, writer, options.logger ?? NullLogger);
    const client = new ProtocolClient(connection, options);
    connection.listen();
    return client;
  }

  request<R>(method: string, params: unknown, options: RequestOptions = {}): Promise<R> {
    if (this.disposed) return Promise.reject(new ProtocolError("E_DISPOSED", "protocol client disposed"));
    if (this.closed) return Promise.reject(new ProtocolError("E_PROTOCOL", "connection closed"));
    if (options.signal?.aborted === true) {
      return Promise.reject(new ProtocolError("E_CANCELLED", `request cancelled: ${method}`));
    }
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const source = new CancellationTokenSource();
    const { promise, resolve, reject } = Promise.withResolvers<R>();
    const requestMarker = Symbol("request");
    let settled = false;

    const finish = (): void => {
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: ProtocolError): void => {
      if (settled) return;
      if (!this.closed && !this.disposed) {
        try {
          source.cancel();
        } catch {
          // 连接已关闭时取消通知无法写出，忽略。
        }
      }
      finish();
      this.pendingRequests.delete(closeHandler);
      reject(error);
      if (error.code === "E_TIMEOUT" || error.code === "E_CANCELLED") {
        this.recordUnansweredRequest(requestMarker);
      }
    };
    const closeHandler = (error: ProtocolError): void => fail(error);
    this.pendingRequests.add(closeHandler);
    const onAbort = (): void => fail(new ProtocolError("E_CANCELLED", `request cancelled: ${method}`));
    const timer = setTimeout(
      () => fail(new ProtocolError("E_TIMEOUT", `request timed out: ${method}`, true)),
      Math.max(1, timeoutMs),
    );

    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.connection.sendRequest(method, params, source.token).then(
        (result) => {
          this.unansweredRequests.delete(requestMarker);
          if (settled) return;
          finish();
          this.pendingRequests.delete(closeHandler);
          resolve(result as R);
        },
        (error: unknown) => {
          this.unansweredRequests.delete(requestMarker);
          if (settled) return;
          finish();
          this.pendingRequests.delete(closeHandler);
          reject(mapServerError(error));
        },
      );
    } catch (error) {
      fail(mapServerError(error));
    }
    return promise.finally(() => source.dispose());
  }

  /** 超时只表示调用方不再等待，不能假定服务端未收到通知。 */
  async notify(method: string, params: unknown, timeoutMs = 2_000): Promise<void> {
    if (this.disposed) throw new ProtocolError("E_DISPOSED", "protocol client disposed");
    if (this.closed) throw new ProtocolError("E_PROTOCOL", "connection closed");
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(() => reject(new ProtocolError("E_TIMEOUT", `notification timed out: ${method}`, true)), timeoutMs);
    try {
      this.connection.sendNotification(method, params).then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(mapServerError(error));
        },
      );
    } catch (error) {
      clearTimeout(timer);
      throw mapServerError(error);
    }
    return promise;
  }

  onFatal(listener: (error: ProtocolError) => void): () => void {
    this.fatalListeners.add(listener);
    return () => this.fatalListeners.delete(listener);
  }

  private handleFatal(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.unansweredRequests.clear();
    const fatal = new ProtocolError("E_PROTOCOL", `protocol error: ${error.message}`);
    this.rejectPending(fatal);
    for (const listener of this.fatalListeners) {
      try {
        listener(fatal);
      } catch {
        // 单个监听器抛错不能阻断其余监听器与连接释放。
      }
    }
    try {
      this.connection.dispose();
    } catch {
      // 连接已损坏，dispose 失败不影响 pending 清理。
    }
  }

  onClose(listener: () => void): () => void {
    const disposable = this.connection.onClose(listener);
    return () => disposable.dispose();
  }

  onError(listener: (error: Error) => void): () => void {
    const disposable = this.connection.onError(([error]) => listener(error));
    return () => disposable.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unansweredRequests.clear();
    this.rejectPending(new ProtocolError("E_DISPOSED", "protocol client disposed"));
    this.connection.dispose();
  }

  private recordUnansweredRequest(marker: symbol): void {
    this.unansweredRequests.add(marker);
    if (this.unansweredRequests.size < MAX_UNANSWERED_REQUESTS) return;
    this.handleFatal(new ProtocolError("E_PROTOCOL", "too many unanswered requests"));
  }

  private rejectPending(error: ProtocolError): void {
    for (const reject of this.pendingRequests) reject(error);
    this.pendingRequests.clear();
  }

  private registerNotifications(): void {
    this.connection.onNotification((method, params) => {
      switch (method) {
        case "textDocument/publishDiagnostics":
          this.handlers.diagnostics?.(params);
          return;
        case "window/logMessage": {
          const message = readString(params, "message");
          const type = readNumber(params, "type");
          if (message !== undefined) this.handlers.logMessage?.(type ?? 4, message);
          return;
        }
        case "$/progress": {
          const token = readProgressToken(params);
          const value = readProperty(params, "value");
          if (token !== undefined) this.handlers.progress?.(token, value);
          return;
        }
        default:
          this.handlers.notification?.(method, params);
      }
    });
  }

  private registerServerHandlers(): void {
    this.connection.onRequest((method, params) => {
      switch (method) {
        case "workspace/configuration":
          return this.handleConfiguration(params);
        case "workspace/workspaceFolders":
          return this.handlers.workspaceFolders?.() ?? null;
        case "window/workDoneProgress/create":
          return null;
        case "workspace/applyEdit":
        case "client/registerCapability":
        case "client/unregisterCapability":
        case "window/showMessageRequest":
          return new ResponseError(ErrorCodes.MethodNotFound, `${method} is not supported`);
        default:
          return new ResponseError(ErrorCodes.MethodNotFound, `unhandled method: ${method}`);
      }
    });
  }

  private handleConfiguration(params: unknown): unknown {
    const items = readArrayProperty(params, "items");
    if (items === undefined) return [];
    return items.map((item) => {
      const section = readString(item, "section");
      const scopeUri = readString(item, "scopeUri");
      return this.handlers.configuration?.(section, scopeUri) ?? null;
    });
  }
}

function mapServerError(error: unknown): ProtocolError {
  if (error instanceof ResponseError) {
    return new ProtocolServerError(error.code, error.message);
  }
  if (error instanceof Error) return new ProtocolError("E_SERVER", error.message);
  return new ProtocolError("E_SERVER", String(error));
}

function readProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Reflect.get(value, key);
}

function readString(value: unknown, key: string): string | undefined {
  const property = readProperty(value, key);
  return typeof property === "string" ? property : undefined;
}

function readNumber(value: unknown, key: string): number | undefined {
  const property = readProperty(value, key);
  return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

function readArrayProperty(value: unknown, key: string): unknown[] | undefined {
  const property = readProperty(value, key);
  return Array.isArray(property) ? property : undefined;
}

function readProgressToken(value: unknown): string | number | undefined {
  const token = readProperty(value, "token");
  return typeof token === "string" || typeof token === "number" ? token : undefined;
}
