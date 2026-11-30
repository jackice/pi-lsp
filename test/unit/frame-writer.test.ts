import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { NotificationMessage } from "vscode-jsonrpc";
import { BoundedFrameWriter, FrameProtocolError } from "../../src/protocol/frames.js";

describe("BoundedFrameWriter", () => {
  it("writes a Content-Length frame", async () => {
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    const writer = new BoundedFrameWriter(stream);
    const message: NotificationMessage = { jsonrpc: "2.0", method: "initialized", params: {} };
    await writer.write(message);
    const text = Buffer.concat(chunks).toString("utf8");
    expect(text.startsWith("Content-Length: ")).toBe(true);
    const [, body] = text.split("\r\n\r\n");
    expect(JSON.parse(body!)).toEqual({ jsonrpc: "2.0", method: "initialized", params: {} });
  });

  it("rejects a message above the frame limit", async () => {
    const stream = new PassThrough();
    const writer = new BoundedFrameWriter(stream, { maxFrameBytes: 16 });
    const message: NotificationMessage = { jsonrpc: "2.0", method: "x", params: { long: "x".repeat(32) } };
    await expect(writer.write(message)).rejects.toBeInstanceOf(
      FrameProtocolError,
    );
  });
});
