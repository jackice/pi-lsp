import type { Readable, Writable } from "node:stream";
import {
  AbstractMessageReader,
  AbstractMessageWriter,
  type DataCallback,
  type Message,
  type MessageWriter,
} from "vscode-jsonrpc";

export interface FrameLimits {
  maxHeaderBytes: number;
  maxFrameBytes: number;
  maxQueuedBytes: number;
  maxMessagesPerWindow: number;
  windowMs: number;
}

export const DEFAULT_FRAME_LIMITS: FrameLimits = {
  maxHeaderBytes: 8 * 1024,
  maxFrameBytes: 8 * 1024 * 1024,
  maxQueuedBytes: 16 * 1024 * 1024,
  maxMessagesPerWindow: 1000,
  windowMs: 10_000,
};

export class FrameProtocolError extends Error {
  readonly code = "E_PROTOCOL";

  constructor(message: string) {
    super(message);
    this.name = "FrameProtocolError";
  }
}

const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "ascii");
const CONTENT_LENGTH = /^Content-Length:\s*(\d+)\s*$/i;

interface ParsedHeader {
  length: number;
  consumed: number;
}

function parseHeader(buffer: Buffer, maxHeaderBytes: number, maxFrameBytes: number): ParsedHeader | "incomplete" {
  const end = buffer.indexOf(HEADER_TERMINATOR);
  if (end === -1) {
    if (buffer.length > maxHeaderBytes) throw new FrameProtocolError("header exceeds limit");
    return "incomplete";
  }
  if (end > maxHeaderBytes) throw new FrameProtocolError("header exceeds limit");
  const text = buffer.subarray(0, end).toString("ascii");
  let length: number | undefined;
  for (const line of text.split("\r\n")) {
    const match = CONTENT_LENGTH.exec(line);
    if (match === null) continue;
    if (length !== undefined) throw new FrameProtocolError("duplicate Content-Length");
    length = Number(match[1]);
  }
  if (length === undefined) throw new FrameProtocolError("missing Content-Length");
  if (!Number.isSafeInteger(length) || length < 0) throw new FrameProtocolError("invalid Content-Length");
  if (length > maxFrameBytes) throw new FrameProtocolError("frame exceeds limit");
  return { length, consumed: end + HEADER_TERMINATOR.length };
}

function parseMessage(body: Buffer): Message {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    throw new FrameProtocolError("invalid JSON body");
  }
  if (typeof value !== "object" || value === null || !("jsonrpc" in value) || value.jsonrpc !== "2.0") {
    throw new FrameProtocolError("invalid JSON-RPC message");
  }
  // 已通过最小 JSON-RPC 结构校验；具体 method/id 形状由 vscode-jsonrpc 继续分发。
  return value as Message;
}

export class BoundedFrameReader extends AbstractMessageReader {
  private readonly stream: Readable;
  private readonly limits: FrameLimits;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private listening = false;
  private failed = false;
  private readonly messageTimes: number[] = [];
  private readonly onData = (chunk: Buffer | string): void => {
    if (this.failed) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    this.drain();
  };

  constructor(stream: Readable, limits: Partial<FrameLimits> = {}) {
    super();
    this.stream = stream;
    this.limits = { ...DEFAULT_FRAME_LIMITS, ...limits };
  }

  listen(callback: DataCallback): { dispose(): void } {
    if (this.listening) throw new Error("reader already listening");
    this.listening = true;
    this.stream.on("data", this.onData);
    this.stream.on("end", () => this.fireClose());
    this.stream.on("error", (error: Error) => this.fail(new FrameProtocolError(error.message)));
    this.callback = callback;
    this.drain();
    return { dispose: () => this.dispose() };
  }

  override dispose(): void {
    this.stream.off("data", this.onData);
    this.buffer = Buffer.alloc(0);
    super.dispose();
  }

  private callback: DataCallback | undefined;

  private drain(): void {
    while (!this.failed && this.callback !== undefined) {
      let header: ParsedHeader | "incomplete";
      try {
        header = parseHeader(this.buffer, this.limits.maxHeaderBytes, this.limits.maxFrameBytes);
      } catch (error) {
        this.fail(error);
        return;
      }
      if (header === "incomplete") {
        if (this.buffer.length > this.limits.maxQueuedBytes) {
          this.fail(new FrameProtocolError("queued bytes exceed limit"));
        }
        return;
      }
      const frameEnd = header.consumed + header.length;
      if (this.buffer.length < frameEnd) {
        if (this.buffer.length > this.limits.maxQueuedBytes) {
          this.fail(new FrameProtocolError("queued bytes exceed limit"));
        }
        return;
      }
      const body = this.buffer.subarray(header.consumed, frameEnd);
      this.buffer = this.buffer.subarray(frameEnd);
      if (!this.admitMessage()) return;
      let message: Message;
      try {
        message = parseMessage(body);
      } catch (error) {
        this.fail(error);
        return;
      }
      try {
        this.callback(message);
      } catch (error) {
        this.fail(error);
        return;
      }
    }
  }

  private admitMessage(): boolean {
    const now = Date.now();
    const windowStart = now - this.limits.windowMs;
    while (this.messageTimes.length > 0 && this.messageTimes[0]! < windowStart) this.messageTimes.shift();
    if (this.messageTimes.length >= this.limits.maxMessagesPerWindow) {
      this.fail(new FrameProtocolError("message rate exceeds limit"));
      return false;
    }
    this.messageTimes.push(now);
    return true;
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.stream.off("data", this.onData);
    this.fireError(error instanceof Error ? error : new FrameProtocolError(String(error)));
  }
}

export class BoundedFrameWriter extends AbstractMessageWriter implements MessageWriter {
  private readonly stream: Writable;
  private readonly maxFrameBytes: number;

  constructor(stream: Writable, limits: Partial<Pick<FrameLimits, "maxFrameBytes">> = {}) {
    super();
    this.stream = stream;
    this.maxFrameBytes = limits.maxFrameBytes ?? DEFAULT_FRAME_LIMITS.maxFrameBytes;
    stream.on("error", (error: Error) => this.fireError(error));
    stream.on("close", () => this.fireClose());
  }

  async write(message: Message): Promise<void> {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    if (body.length > this.maxFrameBytes) throw new FrameProtocolError("frame exceeds limit");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const ok = this.stream.write(Buffer.concat([header, body]), (error) => {
      if (error) {
        this.fireError(error);
        reject(error);
        return;
      }
      resolve();
    });
    if (!ok) this.stream.once("drain", resolve);
    return promise;
  }

  end(): void {
    this.stream.end();
  }
}

export function frameMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}
