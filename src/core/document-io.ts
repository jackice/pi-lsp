import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;

export interface FileSnapshot {
  path: string;
  uri: string;
  text: string;
  hash: string;
  size: number;
}

export type SnapshotErrorCode = "E_FILE" | "E_TOO_LARGE" | "E_BINARY" | "E_ENCODING";

export interface SnapshotError {
  ok: false;
  code: SnapshotErrorCode;
  message: string;
}

export type SnapshotResult = { ok: true; value: FileSnapshot } | SnapshotError;

export async function readSnapshot(path: string, uri: string): Promise<SnapshotResult> {
  let lastError: SnapshotResult | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await readSnapshotOnce(path, uri);
    if (result.ok || result.code !== "E_FILE") return result;
    lastError = result;
  }
  return lastError ?? { ok: false, code: "E_FILE", message: `file not found: ${path}` };
}

async function readSnapshotOnce(path: string, uri: string): Promise<SnapshotResult> {
  const before = await stat(path).catch(() => undefined);
  if (before === undefined) return { ok: false, code: "E_FILE", message: `file not found: ${path}` };
  if (!before.isFile()) return { ok: false, code: "E_FILE", message: `not a regular file: ${path}` };
  if (before.size > MAX_DOCUMENT_BYTES) {
    return { ok: false, code: "E_TOO_LARGE", message: `file exceeds 2 MiB: ${path}` };
  }
  const buffer = await readFile(path).catch((error: unknown) => error);
  if (!Buffer.isBuffer(buffer)) return { ok: false, code: "E_FILE", message: `cannot read file: ${path}` };
  const after = await stat(path).catch(() => undefined);
  if (after === undefined || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    return { ok: false, code: "E_FILE", message: `file changed while reading: ${path}` };
  }
  if (buffer.length > MAX_DOCUMENT_BYTES) {
    return { ok: false, code: "E_TOO_LARGE", message: `file exceeds 2 MiB: ${path}` };
  }
  if (looksBinary(buffer)) return { ok: false, code: "E_BINARY", message: `file is not text: ${path}` };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return { ok: false, code: "E_ENCODING", message: `file is not valid UTF-8: ${path}` };
  }
  const hash = createHash("sha256").update(buffer).digest("hex");
  return { ok: true, value: { path, uri, text, hash, size: buffer.length } };
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8 * 1024);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}
