import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes, ResponseError, createMessageConnection, type MessageConnection } from "vscode-jsonrpc/node";
import {
  ProtocolClient,
  ProtocolError,
  ProtocolServerError,
  type ProtocolClientOptions,
  type ProtocolHandlers,
} from "../../src/protocol/client.js";
import { BoundedFrameReader, BoundedFrameWriter } from "../../src/protocol/frames.js";

interface Harness {
  client: ProtocolClient;
  server: MessageConnection;
  toClient: PassThrough;
  close(): void;
}

interface ClientOptions {
  handlers?: ProtocolHandlers;
}

function pendingRequestCount(client: ProtocolClient): number {
  const value: unknown = Reflect.get(client, "pendingRequests");
  if (!(value instanceof Set)) throw new Error("pendingRequests set is missing");
  return value.size;
}

function connectionOf(client: ProtocolClient): { dispose: () => void } {
  const connection: unknown = Reflect.get(client, "connection");
  if (connection === null || typeof connection !== "object" || typeof Reflect.get(connection, "dispose") !== "function") {
    throw new Error("connection.dispose is missing");
  }
  return connection as { dispose: () => void };
}

function connected(options: ClientOptions = {}): Harness {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const server = createMessageConnection(
    new BoundedFrameReader(clientToServer),
    new BoundedFrameWriter(serverToClient),
  );
  server.listen();
  const clientOptions: ProtocolClientOptions =
    options.handlers === undefined ? {} : { handlers: options.handlers };
  const client = ProtocolClient.connect(serverToClient, clientToServer, clientOptions);
  return {
    client,
    server,
    toClient: serverToClient,
    close: () => {
      client.dispose();
      server.dispose();
      clientToServer.destroy();
      serverToClient.destroy();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ProtocolClient", () => {
  it("completes a request roundtrip", async () => {
    const h = connected();
    h.server.onRequest("test/echo", (params) => params);
    await expect(h.client.request("test/echo", { value: 1 })).resolves.toEqual({ value: 1 });
    h.close();
  });

  it("maps a server error", async () => {
    const h = connected();
    h.server.onRequest("test/fail", () => {
      throw new ResponseError(ErrorCodes.InvalidParams, "bad input");
    });
    await expect(h.client.request("test/fail", {})).rejects.toMatchObject({
      code: "E_SERVER",
      serverCode: ErrorCodes.InvalidParams,
      message: "bad input",
    });
    h.close();
  });

  it("times out and cancels the request", async () => {
    vi.useFakeTimers();
    const h = connected();
    const cancelled = Promise.withResolvers<void>();
    h.server.onRequest("test/slow", (_params, token) => {
      token.onCancellationRequested(() => cancelled.resolve());
      return new Promise(() => undefined);
    });
    const request = h.client.request("test/slow", {}, { timeoutMs: 20 });
    const expectation = expect(request).rejects.toMatchObject({ code: "E_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(20);
    await expectation;
    await vi.advanceTimersByTimeAsync(20);
    await cancelled.promise;
    h.close();
  });

  it("honours an AbortSignal", async () => {
    const h = connected();
    const controller = new AbortController();
    const promise = h.client.request("test/wait", {}, { signal: controller.signal, timeoutMs: 5_000 });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: "E_CANCELLED" });
    h.close();
  });

  it("keeps other requests running when one concurrent request is cancelled", async () => {
    const h = connected();
    h.server.onRequest("test/echo", (params) => params);
    h.server.onRequest("test/never", () => new Promise(() => undefined));
    const controller = new AbortController();
    const cancelled = h.client.request("test/never", {}, { signal: controller.signal, timeoutMs: 5_000 });
    const other = h.client.request("test/echo", { value: 2 });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "E_CANCELLED" });
    await expect(other).resolves.toEqual({ value: 2 });
    h.close();
  });

  it("does not retain pending state for an already aborted request", async () => {
    const h = connected();
    const controller = new AbortController();
    controller.abort();
    await expect(
      h.client.request("test/echo", {}, { signal: controller.signal, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(pendingRequestCount(h.client)).toBe(0);
    h.close();
  });

  it("isolates fatal listener failures and still disposes the connection", async () => {
    const h = connected();
    const seen: string[] = [];
    const disposeSpy = vi.spyOn(connectionOf(h.client), "dispose");
    h.client.onFatal(() => {
      seen.push("first");
      throw new Error("listener failed");
    });
    h.client.onFatal(() => {
      seen.push("second");
    });
    h.client.request("test/never", {}, { timeoutMs: 5_000 }).catch(() => undefined);
    h.toClient.write("Content-Length: 99999999\r\n\r\n");
    await vi.waitFor(() => expect(seen).toEqual(["first", "second"]));
    expect(disposeSpy).toHaveBeenCalled();
    h.server.dispose();
  });

  it("answers workspace/configuration through the handler", async () => {
    const h = connected({
      handlers: {
        configuration: (section) => (section === "python" ? { interpreter: "/usr/bin/python3" } : null),
      },
    });
    const response = await h.server.sendRequest("workspace/configuration", {
      items: [{ section: "python" }, { section: "other" }],
    });
    expect(response).toEqual([{ interpreter: "/usr/bin/python3" }, null]);
    h.close();
  });

  it("returns workspace folders from the handler", async () => {
    const folders = [{ uri: "file:///tmp/project", name: "project" }];
    const h = connected({ handlers: { workspaceFolders: () => folders } });
    await expect(h.server.sendRequest("workspace/workspaceFolders")).resolves.toEqual(folders);
    h.close();
  });

  it("rejects unsupported server requests", async () => {
    const h = connected();
    await expect(h.server.sendRequest("workspace/applyEdit", {})).rejects.toBeInstanceOf(ResponseError);
    await expect(h.server.sendRequest("unknown/request", {})).rejects.toMatchObject({ code: ErrorCodes.MethodNotFound });
    h.close();
  });

  it("routes diagnostics notifications", async () => {
    const received = Promise.withResolvers<unknown>();
    const h = connected({ handlers: { diagnostics: (params) => received.resolve(params) } });
    await h.server.sendNotification("textDocument/publishDiagnostics", { uri: "file:///tmp/a.ts", diagnostics: [] });
    await expect(received.promise).resolves.toEqual({ uri: "file:///tmp/a.ts", diagnostics: [] });
    h.close();
  });

  it("fails pending requests and reports a fatal protocol error", async () => {
    const h = connected();
    const fatal = Promise.withResolvers<ProtocolError>();
    h.client.onFatal((error) => fatal.resolve(error));
    h.server.onRequest("test/never", () => new Promise(() => undefined));
    const pending = h.client.request("test/never", {}, { timeoutMs: 5_000 });
    h.toClient.write("Content-Length: 99999999\r\n\r\n");
    await expect(pending).rejects.toMatchObject({ code: "E_PROTOCOL" });
    await expect(fatal.promise).resolves.toMatchObject({ code: "E_PROTOCOL" });
    h.server.dispose();
  });

  it("rejects new requests after dispose", async () => {
    const h = connected();
    h.client.dispose();
    await expect(h.client.request("test/echo", {})).rejects.toMatchObject({ code: "E_DISPOSED" });
    h.server.dispose();
  });

  it("wraps server errors", () => {
    expect(new ProtocolServerError(1, "x")).toBeInstanceOf(ProtocolError);
  });
});
