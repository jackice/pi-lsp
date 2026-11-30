import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { BoundedFrameReader, FrameProtocolError, frameMessage } from "../../src/protocol/frames.js";

function collect(reader: BoundedFrameReader): { messages: unknown[]; errors: Error[] } {
  const messages: unknown[] = [];
  const errors: Error[] = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));
  return { messages, errors };
}

describe("BoundedFrameReader", () => {
  it("parses fragmented header and body", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream);
    const { messages, errors } = collect(reader);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    stream.write(`Content-Len`);
    stream.write(`gth: ${Buffer.byteLength(body)}\r\n\r\n`);
    stream.write(body.slice(0, 10));
    stream.write(body.slice(10));
    await Promise.resolve();
    expect(errors).toEqual([]);
    expect(messages).toEqual([JSON.parse(body)]);
  });

  it("parses two frames in one chunk", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream);
    const { messages } = collect(reader);
    stream.write(Buffer.concat([frameMessage({ jsonrpc: "2.0", method: "a" }), frameMessage({ jsonrpc: "2.0", method: "b" })]));
    await Promise.resolve();
    expect(messages).toMatchObject([{ method: "a" }, { method: "b" }]);
  });

  it("rejects a missing Content-Length header", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream);
    const { errors } = collect(reader);
    stream.write(`Content-Type: application/json\r\n\r\n{}`);
    await Promise.resolve();
    const error = errors[0];
    expect(error).toBeInstanceOf(FrameProtocolError);
    if (!(error instanceof FrameProtocolError)) throw new Error("expected protocol error");
    expect(error.code).toBe("E_PROTOCOL");
  });

  it("rejects duplicate Content-Length headers", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream);
    const { errors } = collect(reader);
    stream.write(`Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}`);
    await Promise.resolve();
    expect(errors[0]).toBeInstanceOf(FrameProtocolError);
  });

  it("rejects a header larger than the limit", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream, { maxHeaderBytes: 16 });
    const { errors } = collect(reader);
    stream.write("X".repeat(64));
    await Promise.resolve();
    const error = errors[0];
    expect(error).toBeInstanceOf(FrameProtocolError);
    if (!(error instanceof FrameProtocolError)) throw new Error("expected protocol error");
    expect(error.message).toContain("header");
  });

  it("rejects a declared frame larger than the limit before buffering it", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream, { maxFrameBytes: 32 });
    const { errors, messages } = collect(reader);
    stream.write(`Content-Length: 1024\r\n\r\n`);
    await Promise.resolve();
    expect(messages).toEqual([]);
    const error = errors[0];
    expect(error).toBeInstanceOf(FrameProtocolError);
    if (!(error instanceof FrameProtocolError)) throw new Error("expected protocol error");
    expect(error.message).toContain("frame");
  });

  it("rejects invalid JSON", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream);
    const { errors } = collect(reader);
    stream.write(frameMessage("not json"));
    await Promise.resolve();
    expect(errors[0]).toBeInstanceOf(FrameProtocolError);
  });

  it("rejects a notification rate above the window limit", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream, { maxMessagesPerWindow: 2, windowMs: 10_000 });
    const { errors } = collect(reader);
    stream.write(
      Buffer.concat([
        frameMessage({ jsonrpc: "2.0", method: "a" }),
        frameMessage({ jsonrpc: "2.0", method: "b" }),
        frameMessage({ jsonrpc: "2.0", method: "c" }),
      ]),
    );
    await Promise.resolve();
    const error = errors[0];
    expect(error).toBeInstanceOf(FrameProtocolError);
    if (!(error instanceof FrameProtocolError)) throw new Error("expected protocol error");
    expect(error.message).toContain("rate");
  });

  it("stops reading after a protocol error", async () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream, { maxFrameBytes: 4 });
    const { errors, messages } = collect(reader);
    stream.write(`Content-Length: 5\r\n\r\n`);
    stream.write(frameMessage({ jsonrpc: "2.0", method: "after" }));
    await Promise.resolve();
    expect(errors).toHaveLength(1);
    expect(messages).toEqual([]);
  });

  it("dispose removes the stream listener", () => {
    const stream = new PassThrough();
    const reader = new BoundedFrameReader(stream);
    collect(reader);
    expect(stream.listenerCount("data")).toBe(1);
    reader.dispose();
    expect(stream.listenerCount("data")).toBe(0);
  });
});
