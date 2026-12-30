import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { adapterFor, detectLanguage } from "../adapters/registry.js";
import { resolveWorkspaceRoot } from "../adapters/root.js";
import type { EffectiveConfig, LanguageId } from "../config.js";
import { DiagnosticStore, parsePushParams, type DiagnosticRecord, type LspDiagnostic } from "./diagnostics.js";
import { readSnapshot, type FileSnapshot } from "./document-io.js";
import { DocumentStore } from "./document-store.js";
import { isRecord } from "./guards.js";
import { canonicalJoin, canonicalize, displayPath, fromFileUri, isInside, toFileUri } from "./paths.js";
import { codePointColumnToUtf16, lineText, utf16ToCodePointColumn } from "./positions.js";
import { SOFT_OUTPUT_BYTES, SnapshotPager, boundText, type CursorBinding } from "./result.js";
import { ServerManager, type Lease, type ManagerErrorCode } from "./server-manager.js";
import type { Range } from "./diagnostics.js";

export type QueryAction =
  | "definition"
  | "type_definition"
  | "implementation"
  | "references"
  | "hover"
  | "document_symbols"
  | "workspace_symbols"
  | "diagnostics"
  | "status"
  | "reload"
  | "page";

export type Status =
  | "ok"
  | "partial"
  | "pending"
  | "stale"
  | "unsupported"
  | "unavailable"
  | "cancelled"
  | "timeout"
  | "denied"
  | "error";

export interface QueryInput {
  action: QueryAction;
  file?: string;
  line?: number;
  column?: number;
  query?: string;
  limit?: number;
  cursor?: string;
}

export interface QueryContext {
  ownerId: string;
  worktreeRoot: string;
  agentDir: string;
  config: EffectiveConfig;
  trusted: boolean;
  signal?: AbortSignal | undefined;
}

export interface QueryResponse {
  status: Status;
  content: string;
  truncated?: boolean;
  nextCursor?: string;
  warnings?: string[];
  code?: string;
  message?: string;
  retryable?: boolean;
  /** 供 details/renderer 使用的有界结构化数据，不含协议对象。 */
  items?: readonly QueryItem[];
  freshness?: "fresh" | "stale" | "unverified" | "pending" | "none";
  servers?: readonly { label: string; state: string }[];
  generation?: number;
  pageAction?: QueryAction;
}

export interface QueryItem {
  path: string;
  line: number;
  column: number;
  text: string;
  external?: boolean;
  encoding?: "utf-16";
  name?: string;
  kind?: string;
  depth?: number;
  severity?: "error" | "warning" | "info" | "hint" | "diagnostic";
  code?: string;
  message?: string;
  freshness?: "fresh" | "stale" | "unverified" | "pending" | "none";
}

interface ResolvedFile {
  path: string;
  uri: string;
  language: LanguageId;
}

interface ServerStores {
  generation: number;
  documents: DocumentStore;
  diagnostics: DiagnosticStore;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const HOVER_BYTES = 2048;
const QUERY_TIMEOUT_MS = 10_000;
const WORKSPACE_QUERY_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_QUERIES_PER_SERVER = 4;

export class QueryService {
  private readonly manager: ServerManager;
  private readonly pager: SnapshotPager;
  private readonly stores = new Map<string, ServerStores>();
  private readonly activeQueries = new Map<string, number>();

  constructor(manager: ServerManager, pager: SnapshotPager = new SnapshotPager()) {
    this.manager = manager;
    this.pager = pager;
  }

  async execute(input: QueryInput, context: QueryContext): Promise<QueryResponse> {
    const limit = normalizeLimit(input.limit);
    if (input.action === "page") return this.page(input.cursor, limit, context);
    if (input.action === "status") return this.status(context);
    if (input.action === "reload") return this.reload(input, context);
    if (input.action === "workspace_symbols") return this.workspaceSymbols(input, context, limit);
    if (input.action === "document_symbols") return this.documentSymbols(input, context, limit);
    if (input.action === "hover") return this.hover(input, context);
    if (input.action === "diagnostics") return this.diagnostics(input, context, limit);
    return this.locationQuery(input, context, limit);
  }

  dispose(): void {
    this.pager.clear();
    this.stores.clear();
    this.activeQueries.clear();
  }

  private async resolveFile(context: QueryContext, file: string | undefined): Promise<ResolvedFile | QueryResponse> {
    if (file === undefined || file.length === 0) return error("error", "E_FILE", "file is required");
    if (isAbsolute(file)) return error("error", "E_FILE", "file must be relative to the workspace");
    const joined = canonicalJoin(context.worktreeRoot, file);
    if (joined === undefined) return error("denied", "E_DENIED", "file escapes the workspace");
    const canonical = await canonicalize(joined);
    if (canonical === undefined) return error("error", "E_FILE", `file not found: ${file}`);
    if (!isInside(canonical, context.worktreeRoot)) {
      return error("denied", "E_DENIED", "file resolves outside the workspace");
    }
    const info = await stat(canonical).catch(() => undefined);
    if (info === undefined || !info.isFile()) return error("error", "E_FILE", `not a file: ${file}`);
    const language = detectLanguage(canonical);
    if (language === undefined) return error("unsupported", "E_LANGUAGE", `unsupported file type: ${basename(file)}`);
    return { path: canonical, uri: toFileUri(canonical), language };
  }

  private async acquire(
    file: ResolvedFile,
    context: QueryContext,
  ): Promise<{ ok: true; lease: Lease; stores: ServerStores } | { ok: false; response: QueryResponse }> {
    const configuredRoot = context.config.roots[file.language];
    let rootPath: string | undefined;
    if (configuredRoot !== undefined) {
      const joined = canonicalJoin(context.worktreeRoot, configuredRoot);
      const canonical = joined === undefined ? undefined : await canonicalize(joined);
      if (canonical !== undefined && isInside(file.path, canonical)) rootPath = canonical;
    }
    if (rootPath === undefined) {
      const root = await resolveWorkspaceRoot(adapterFor(file.language), file.path, context.worktreeRoot);
      if (!root.ok) return { ok: false, response: error("error", root.code, root.message) };
      rootPath = root.value.root;
    }
    if (context.config.projectDisabled) {
      return { ok: false, response: error("denied", "E_DENIED", "LSP is disabled by project configuration") };
    }
    if (context.config.disabledLanguages.has(file.language)) {
      return { ok: false, response: error("denied", "E_DENIED", `${file.language} is disabled by configuration`) };
    }
    const acquired = await this.manager.acquire(
      {
        language: file.language,
        root: rootPath,
        worktreeRoot: context.worktreeRoot,
        config: context.config,
        trusted: context.trusted,
      },
      context.signal,
    );
    if (!acquired.ok) return { ok: false, response: fromManagerError(acquired.error) };
    const lease = acquired.lease;
    let stores = this.stores.get(lease.key);
    if (stores === undefined || stores.generation !== lease.generation) {
      const documents = new DocumentStore({
        client: lease.server.client,
        generation: lease.generation,
        capabilities: { ...lease.server.capabilities },
      });
      const diagnostics = new DiagnosticStore({
        client: lease.server.client,
        generation: lease.generation,
        capabilities: { ...lease.server.capabilities },
        isTracked: (uri) => {
          const current = documents.current(uri);
          return current === undefined ? undefined : { version: current.version, hash: current.hash };
        },
      });
      const stopListening = lease.server.onDiagnostics((params) => {
        const push = parsePushParams(params);
        if (push !== undefined) diagnostics.acceptPush(push);
      });
      stores = { generation: lease.generation, documents, diagnostics };
      this.stores.set(lease.key, stores);
      lease.server.beforeStop.add(async () => {
        stopListening();
        await documents.closeAll();
        diagnostics.clear();
        if (this.stores.get(lease.key) === stores) this.stores.delete(lease.key);
      });
    }
    return { ok: true, lease, stores };
  }

  private beginQuery(key: string): (() => void) | undefined {
    const active = this.activeQueries.get(key) ?? 0;
    if (active >= MAX_CONCURRENT_QUERIES_PER_SERVER) return undefined;
    this.activeQueries.set(key, active + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.activeQueries.get(key) ?? 1) - 1;
      if (next <= 0) this.activeQueries.delete(key);
      else this.activeQueries.set(key, next);
    };
  }

  private async prepare(
    file: ResolvedFile,
    context: QueryContext,
    budgetMs: number,
  ): Promise<
    | {
        ok: true;
        lease: Lease;
        stores: ServerStores;
        snapshot: FileSnapshot;
        deadline: number;
        releaseDocument: () => void;
      }
    | { ok: false; response: QueryResponse }
  > {
    const acquired = await this.acquire(file, context);
    if (!acquired.ok) return acquired;
    const releaseQuery = this.beginQuery(acquired.lease.key);
    if (releaseQuery === undefined) {
      acquired.lease.release();
      return {
        ok: false,
        response: error("pending", "E_BUSY", "too many concurrent queries for this language server", true),
      };
    }
    const deadline = Date.now() + budgetMs;
    const rawLease = acquired.lease;
    const lease: Lease = {
      key: rawLease.key,
      generation: rawLease.generation,
      server: rawLease.server,
      release: () => {
        releaseQuery();
        rawLease.release();
      },
    };
    const snapshot = await readSnapshot(file.path, file.uri);
    if (!snapshot.ok) {
      lease.release();
      return { ok: false, response: error("error", snapshot.code, snapshot.message) };
    }
    if (Date.now() >= deadline) {
      lease.release();
      return { ok: false, response: error("timeout", "E_TIMEOUT", "query budget exhausted before document sync", true) };
    }
    const releaseDocument = acquired.stores.documents.acquire(file.uri);
    const previous = acquired.stores.documents.current(file.uri);
    if (previous !== undefined && previous.hash !== snapshot.value.hash) {
      acquired.stores.diagnostics.markPending(file.uri);
    }
    const sync = await acquired.stores.documents.syncSnapshot(snapshot.value, deadline);
    if (!sync.ok) {
      releaseDocument();
      lease.release();
      if (Date.now() >= deadline) {
        return { ok: false, response: error("timeout", "E_TIMEOUT", "query budget exhausted during document sync", true) };
      }
      const status = sync.code === "E_UNSUPPORTED" ? "unsupported" : sync.code === "E_BUSY" ? "pending" : "error";
      return { ok: false, response: error(status, sync.code, sync.message) };
    }
    if (Date.now() >= deadline) {
      releaseDocument();
      lease.release();
      return { ok: false, response: error("timeout", "E_TIMEOUT", "query budget exhausted after document sync", true) };
    }
    return {
      ok: true,
      lease,
      stores: acquired.stores,
      snapshot: snapshot.value,
      deadline,
      releaseDocument,
    };
  }

  private async inputStillCurrent(snapshot: FileSnapshot): Promise<boolean> {
    const read = await readSnapshot(snapshot.path, snapshot.uri);
    return read.ok && read.value.hash === snapshot.hash;
  }

  private async locationQuery(input: QueryInput, context: QueryContext, limit: number): Promise<QueryResponse> {
    const file = await this.resolveFile(context, input.file);
    if ("status" in file) return file;
    if (input.line === undefined || input.column === undefined) {
      return error("error", "E_POSITION", "line and column are required");
    }
    const capability = capabilityFor(input.action, file.language);
    if (capability === undefined) return error("unsupported", "E_ACTION", `unsupported action: ${input.action}`);
    const prepared = await this.prepare(file, context, QUERY_TIMEOUT_MS);
    if (!prepared.ok) return prepared.response;
    const { lease, snapshot, deadline, releaseDocument } = prepared;
    try {
      if (!hasCapability(lease.server.capabilities, capability)) {
        return error("unsupported", "E_CAPABILITY", `server does not support ${String(capability)}`);
      }
      const line = lineText(snapshot.text, input.line);
      if (line === undefined) return error("error", "E_POSITION", `line ${input.line} is outside the file`);
      const converted = codePointColumnToUtf16(line, input.column);
      if (!converted.ok) return error("error", converted.error.code, converted.error.message);
      const params: Record<string, unknown> = {
        textDocument: { uri: file.uri },
        position: { line: input.line - 1, character: converted.character },
      };
      if (input.action === "references") params.context = { includeDeclaration: true };
      const method = METHOD_BY_ACTION[input.action];
      if (method === undefined) return error("unsupported", "E_ACTION", `unsupported action: ${input.action}`);
      const result = await lease.server.client.request<unknown>(method, params, {
        timeoutMs: Math.max(1, deadline - Date.now()),
        signal: context.signal,
      });
      if (!lease.server.isAlive()) return error("stale", "E_STALE", "language server generation changed");
      if (!(await this.inputStillCurrent(snapshot))) return error("stale", "E_STALE", "input file changed during the request");
      return this.formatLocations(result, file, context, limit, lease, snapshot, input.action);
    } catch (caught) {
      return fromProtocolError(caught);
    } finally {
      releaseDocument();
      lease.release();
    }
  }

  private async hover(input: QueryInput, context: QueryContext): Promise<QueryResponse> {
    const file = await this.resolveFile(context, input.file);
    if ("status" in file) return file;
    if (input.line === undefined || input.column === undefined) {
      return error("error", "E_POSITION", "line and column are required");
    }
    const prepared = await this.prepare(file, context, QUERY_TIMEOUT_MS);
    if (!prepared.ok) return prepared.response;
    const { lease, snapshot, deadline, releaseDocument } = prepared;
    try {
      if (!hasCapability(lease.server.capabilities, "hoverProvider")) {
        return error("unsupported", "E_CAPABILITY", "server does not support hover");
      }
      const line = lineText(snapshot.text, input.line);
      if (line === undefined) return error("error", "E_POSITION", `line ${input.line} is outside the file`);
      const converted = codePointColumnToUtf16(line, input.column);
      if (!converted.ok) return error("error", converted.error.code, converted.error.message);
      const result = await lease.server.client.request<unknown>(
        "textDocument/hover",
        { textDocument: { uri: file.uri }, position: { line: input.line - 1, character: converted.character } },
        { timeoutMs: Math.max(1, deadline - Date.now()), signal: context.signal },
      );
      if (!lease.server.isAlive()) return error("stale", "E_STALE", "language server generation changed");
      if (!(await this.inputStillCurrent(snapshot))) return error("stale", "E_STALE", "input file changed during the request");
      const text = hoverText(result);
      if (text.length === 0) return { status: "ok", content: "no hover information", items: [] };
      const bounded = boundText(text, HOVER_BYTES);
      return {
        status: bounded.truncated ? "partial" : "ok",
        content: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
        items: [],
      };
    } catch (caught) {
      return fromProtocolError(caught);
    } finally {
      releaseDocument();
      lease.release();
    }
  }

  private async documentSymbols(input: QueryInput, context: QueryContext, limit: number): Promise<QueryResponse> {
    const file = await this.resolveFile(context, input.file);
    if ("status" in file) return file;
    const prepared = await this.prepare(file, context, QUERY_TIMEOUT_MS);
    if (!prepared.ok) return prepared.response;
    const { lease, snapshot, deadline, releaseDocument } = prepared;
    try {
      if (!hasCapability(lease.server.capabilities, "documentSymbolProvider")) {
        return error("unsupported", "E_CAPABILITY", "server does not support document symbols");
      }
      const result = await lease.server.client.request<unknown>(
        "textDocument/documentSymbol",
        { textDocument: { uri: file.uri } },
        { timeoutMs: Math.max(1, deadline - Date.now()), signal: context.signal },
      );
      if (!lease.server.isAlive()) return error("stale", "E_STALE", "language server generation changed");
      if (!(await this.inputStillCurrent(snapshot))) return error("stale", "E_STALE", "input file changed during the request");
      const items = documentSymbolItems(result, file, snapshot, context);
      const targetHashes = await this.collectTargetHashes(items, context);
      return this.paginate(items, file, context, lease, limit, "document_symbols", snapshot.hash, targetHashes);
    } catch (caught) {
      return fromProtocolError(caught);
    } finally {
      releaseDocument();
      lease.release();
    }
  }

  private async workspaceSymbols(input: QueryInput, context: QueryContext, limit: number): Promise<QueryResponse> {
    const query = input.query?.trim();
    if (query === undefined || query.length === 0) return error("error", "E_QUERY", "query is required");
    const file = await this.resolveFile(context, input.file);
    if ("status" in file) return file;
    const prepared = await this.prepare(file, context, WORKSPACE_QUERY_TIMEOUT_MS);
    if (!prepared.ok) return prepared.response;
    const { lease, snapshot, deadline, releaseDocument } = prepared;
    try {
      if (!hasCapability(lease.server.capabilities, "workspaceSymbolProvider")) {
        return error("unsupported", "E_CAPABILITY", "server does not support workspace symbols");
      }
      const result = await lease.server.client.request<unknown>(
        "workspace/symbol",
        { query },
        { timeoutMs: Math.max(1, deadline - Date.now()), signal: context.signal },
      );
      if (!lease.server.isAlive()) return error("stale", "E_STALE", "language server generation changed");
      if (!(await this.inputStillCurrent(snapshot))) return error("stale", "E_STALE", "input file changed during the request");
      const items = workspaceSymbolItems(result, snapshot, context);
      const targetHashes = await this.collectTargetHashes(items, context);
      return this.paginate(items, file, context, lease, limit, "workspace_symbols", snapshot.hash, targetHashes);
    } catch (caught) {
      return fromProtocolError(caught);
    } finally {
      releaseDocument();
      lease.release();
    }
  }

  private async diagnostics(input: QueryInput, context: QueryContext, limit: number): Promise<QueryResponse> {
    const file = await this.resolveFile(context, input.file);
    if ("status" in file) return file;
    const prepared = await this.prepare(file, context, QUERY_TIMEOUT_MS);
    if (!prepared.ok) return prepared.response;
    const { lease, stores, snapshot, deadline, releaseDocument } = prepared;
    try {
      const current = stores.documents.current(file.uri);
      let record: DiagnosticRecord | undefined;
      if (stores.diagnostics.supportsPull && current !== undefined) {
        const pulled = await stores.diagnostics.pull({
          uri: file.uri,
          version: current.version,
          hash: current.hash,
          timeoutMs: Math.max(1, deadline - Date.now()),
          signal: context.signal,
        });
        if (!pulled.ok) {
          if (pulled.status === "timeout") return error("timeout", "E_TIMEOUT", pulled.message, true);
          if (pulled.status === "cancelled") return error("cancelled", "E_CANCELLED", pulled.message);
          if (pulled.status === "unsupported") record = stores.diagnostics.get(file.uri);
          else return error("error", "E_PROTOCOL", pulled.message);
        } else {
          record = pulled.record;
        }
      } else {
        record = stores.diagnostics.get(file.uri);
        if (record === undefined) {
          record = await stores.diagnostics.waitForRecord(
            file.uri,
            Math.min(2_000, Math.max(0, deadline - Date.now())),
            context.signal,
          );
        }
      }
      const currentNow = stores.documents.current(file.uri);
      if (record !== undefined && currentNow !== undefined && (record.version !== currentNow.version || record.hash !== currentNow.hash)) {
        stores.diagnostics.invalidate(file.uri);
        record = undefined;
        if (!stores.diagnostics.supportsPull) {
          record = await stores.diagnostics.waitForRecord(
            file.uri,
            Math.min(2_000, Math.max(0, deadline - Date.now())),
            context.signal,
          );
        }
      }
      if (record === undefined) {
        return {
          status: "pending",
          content: "diagnostics: no result received yet (not necessarily clean)",
          freshness: "pending",
          items: [],
        };
      }
      if (!(await this.inputStillCurrent(snapshot))) return error("stale", "E_STALE", "input file changed during the request");
      const items = record.diagnostics.map((diagnostic) => ({
        ...formatDiagnostic(diagnostic, file, snapshot, context),
        freshness: record.freshness,
      }));
      const targetHashes = await this.collectTargetHashes(items, context);
      const paginated = this.paginate(items, file, context, lease, limit, "diagnostics", snapshot.hash, targetHashes, record.freshness);
      const incomplete = record.truncated || record.invalid > 0;
      if (record.truncated) paginated.warnings = [...(paginated.warnings ?? []), `diagnostics truncated (${record.dropped} dropped)`];
      if (record.invalid > 0) {
        paginated.warnings = [...(paginated.warnings ?? []), `diagnostics ignored ${record.invalid} invalid entries`];
      }
      if (incomplete) {
        paginated.truncated = true;
        if (paginated.status === "ok") paginated.status = "partial";
        if (paginated.items !== undefined && paginated.items.length === 0) {
          paginated.content = "diagnostics: incomplete result (not necessarily clean)";
        }
      }
      paginated.generation = lease.generation;
      if (record.freshness !== "fresh") {
        paginated.status = record.freshness === "pending" ? "pending" : "partial";
        paginated.warnings = [...(paginated.warnings ?? []), `diagnostics are ${record.freshness}`];
      }
      if (paginated.nextCursor !== undefined) {
        const annotation: { warnings?: readonly string[]; freshness?: string; status?: string; truncated?: boolean } = {};
        if (paginated.warnings !== undefined) annotation.warnings = paginated.warnings;
        annotation.freshness = record.freshness;
        annotation.status = paginated.status;
        if (incomplete) annotation.truncated = true;
        this.pager.annotate(paginated.nextCursor, annotation);
      }
      return paginated;
    } catch (caught) {
      return fromProtocolError(caught);
    } finally {
      releaseDocument();
      lease.release();
    }
  }

  private async status(context: QueryContext): Promise<QueryResponse> {
    const servers = this.manager.status().filter((server) => isInside(server.root, context.worktreeRoot));
    if (servers.length === 0) {
      return {
        status: "ok",
        content:
          "lsp enabled; no language servers running yet. Pass a `file` to a query (for example diagnostics) to start the matching server automatically.",
        items: [],
        servers: [],
      };
    }
    const lines = servers.map(
      (server) =>
        `${server.language} ${server.state} gen=${server.generation} pid=${server.pid ?? "?"} leases=${server.leaseCount} root=${displayPath(context.worktreeRoot, server.root)}${server.cleanupFailed ? " cleanup_failed" : ""}`,
    );
    return {
      status: "ok",
      content: lines.join("\n"),
      items: [],
      servers: servers.map((server) => ({ label: server.language, state: server.state })),
    };
  }

  private async reload(input: QueryInput, context: QueryContext): Promise<QueryResponse> {
    const file = await this.resolveFile(context, input.file);
    if ("status" in file) return file;
    if (context.config.projectDisabled) {
      return error("denied", "E_DENIED", "LSP is disabled by project configuration");
    }
    if (context.config.disabledLanguages.has(file.language)) {
      return error("denied", "E_DENIED", `${file.language} is disabled by configuration`);
    }
    const configuredRoot = context.config.roots[file.language];
    let rootPath: string | undefined;
    if (configuredRoot !== undefined) {
      const joined = canonicalJoin(context.worktreeRoot, configuredRoot);
      const canonical = joined === undefined ? undefined : await canonicalize(joined);
      if (canonical !== undefined && isInside(file.path, canonical)) rootPath = canonical;
    }
    if (rootPath === undefined) {
      const root = await resolveWorkspaceRoot(adapterFor(file.language), file.path, context.worktreeRoot);
      if (!root.ok) return error("error", root.code, root.message);
      rootPath = root.value.root;
    }
    const result = await this.manager.reload(
      {
        language: file.language,
        root: rootPath,
        worktreeRoot: context.worktreeRoot,
        config: context.config,
        trusted: context.trusted,
      },
      context.signal,
    );
    if (!result.ok) return fromManagerError(result.error);
    result.lease.release();
    return { status: "ok", content: `reloaded ${file.language} server at ${displayPath(context.worktreeRoot, rootPath)}`, items: [] };
  }

  private async page(cursor: string | undefined, limit: number, context: QueryContext): Promise<QueryResponse> {
    if (cursor === undefined || cursor.length === 0) return error("error", "E_CURSOR", "cursor is required");
    if (!context.trusted) return error("denied", "E_DENIED", "workspace is not trusted");
    if (context.config.projectDisabled) {
      return error("denied", "E_DENIED", "LSP is disabled by project configuration");
    }
    const binding = this.pager.peek(cursor);
    if (binding === undefined) return error("stale", "E_STALE", "cursor is unknown or expired");
    if (binding.language !== undefined && context.config.disabledLanguages.has(binding.language as LanguageId)) {
      return error("denied", "E_DENIED", `${binding.language} is disabled by configuration`);
    }
    if (binding.serverKey !== undefined) {
      const current = this.manager.status().find((server) => server.key === binding.serverKey);
      if (current === undefined || current.generation !== binding.generation) {
        return error("stale", "E_STALE", "language server generation changed");
      }
    }
    const valid = await this.verifyBinding(binding, context);
    const page = this.pager.page(
      cursor,
      { ownerId: context.ownerId, worktreeRoot: context.worktreeRoot },
      limit,
      () => valid,
      SOFT_OUTPUT_BYTES - 64,
    );
    if (page.status === "denied") return error("denied", "E_DENIED", "cursor belongs to another owner");
    if (page.status === "stale") return error("stale", "E_STALE", "cursor is stale");
    const records = page.records.filter(isQueryItem);
    const warnings = [...(binding.warnings ?? [])];
    const freshness = binding.freshness as QueryResponse["freshness"] | undefined;
    const status = binding.status !== undefined && binding.status !== "ok"
      ? (binding.status as Status)
      : page.truncated
        ? "partial"
        : "ok";
    return {
      status,
      content: page.items.length === 0 ? "(no results)" : page.items.join("\n"),
      ...(page.truncated ? { truncated: true } : {}),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      ...(warnings.length === 0 ? {} : { warnings }),
      ...(freshness === undefined ? {} : { freshness }),
      items: records.length > 0 ? records : page.items.map(itemFromLine),
      pageAction: binding.action as QueryAction,
      generation: binding.generation,
    };
  }

  private async verifyBinding(binding: CursorBinding, context: QueryContext): Promise<boolean> {
    if (binding.inputPath !== undefined && binding.inputHash !== undefined) {
      const read = await readSnapshot(binding.inputPath, toFileUri(binding.inputPath));
      if (!read.ok || read.value.hash !== binding.inputHash || !isInside(binding.inputPath, context.worktreeRoot)) {
        return false;
      }
    }
    for (const [path, hash] of Object.entries(binding.targetHashes ?? {})) {
      const read = await readSnapshot(path, toFileUri(path));
      if (!read.ok || read.value.hash !== hash) return false;
    }
    return true;
  }

  private async collectTargetHashes(
    items: readonly QueryItem[],
    context: QueryContext,
  ): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    let bytes = 0;
    let checked = 0;
    for (const item of items) {
      if (item.path.length === 0 || item.external === true) continue;
      if (checked >= 100 || bytes >= 8 * 1024 * 1024) break;
      const joined = canonicalJoin(context.worktreeRoot, item.path);
      if (joined === undefined) continue;
      const canonical = await canonicalize(joined);
      if (canonical === undefined || !isInside(canonical, context.worktreeRoot)) continue;
      if (hashes[canonical] !== undefined) continue;
      checked += 1;
      const read = await readSnapshot(canonical, toFileUri(canonical));
      if (!read.ok) continue;
      hashes[canonical] = read.value.hash;
      bytes += read.value.size;
    }
    return hashes;
  }

  private paginate(
    items: readonly QueryItem[],
    file: ResolvedFile,
    context: QueryContext,
    lease: Lease,
    limit: number,
    action: QueryAction,
    inputHash: string,
    targetHashes: Record<string, string>,
    freshness?: QueryResponse["freshness"],
  ): QueryResponse {
    const lines = items.map((item) => clipLine(formatItem(item), 2 * 1024));
    const budget = SOFT_OUTPUT_BYTES - 64;
    const selected: string[] = [];
    let used = 0;
    for (const line of lines.slice(0, limit)) {
      const size = Buffer.byteLength(line, "utf8") + 1;
      if (selected.length > 0 && used + size > budget) break;
      selected.push(line);
      used += size;
    }
    const needsPage = selected.length < lines.length;
    let nextCursor: string | undefined;
    let pageTooLarge = false;
    if (needsPage) {
      const pagination = this.pager.create(
        {
          ownerId: context.ownerId,
          worktreeRoot: context.worktreeRoot,
          action,
          generation: lease.generation,
          inputHash,
          inputPath: file.path,
          serverKey: lease.key,
          language: file.language,
          targetHashes,
        },
        lines,
        selected.length,
        items,
      );
      if (pagination !== "too_large") nextCursor = pagination.cursor;
      else pageTooLarge = true;
    }
    const shownItems = items.slice(0, selected.length);
    return {
      status: needsPage ? "partial" : "ok",
      content: selected.length === 0 ? "(no results)" : selected.join("\n"),
      ...(needsPage ? { truncated: true } : {}),
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(freshness === undefined ? {} : { freshness }),
      ...(pageTooLarge ? { warnings: ["result too large to page; showing the first page only"] } : {}),
      items: shownItems,
    };
  }

  private async formatLocations(
    result: unknown,
    file: ResolvedFile,
    context: QueryContext,
    limit: number,
    lease: Lease,
    snapshot: FileSnapshot,
    action: QueryAction,
  ): Promise<QueryResponse> {
    const locations = normalizeLocations(result);
    if (locations.length === 0) return { status: "ok", content: "(no results)", items: [] };
    const items: QueryItem[] = [];
    const seen = new Set<string>();
    for (const location of locations) {
      const key = `${location.uri}:${location.range.start.line}:${location.range.start.character}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const targetPath = safePath(location.uri);
      const external = targetPath === undefined || !isInside(targetPath, context.worktreeRoot);
      let line = location.range.start.line + 1;
      let column = location.range.start.character + 1;
      let encoding: "utf-16" | undefined;
      if (targetPath !== undefined && targetPath === snapshot.path) {
        const text = lineText(snapshot.text, line);
        if (text !== undefined) {
          const converted = utf16ToCodePointColumn(text, location.range.start.character);
          if (converted.ok) column = converted.character;
          else encoding = "utf-16";
        } else {
          encoding = "utf-16";
        }
      } else {
        encoding = "utf-16";
      }
      const path = sanitize(targetPath === undefined ? location.uri : displayPath(context.worktreeRoot, targetPath));
      const text = `${external ? "[external] " : ""}${path}:${line}:${column}${encoding === undefined ? "" : " [utf-16]"}`;
      items.push({ path, line, column, text, ...(external ? { external: true } : {}), ...(encoding === undefined ? {} : { encoding }) });
    }
    const targetHashes = await this.collectTargetHashes(items, context);
    void lease;
    return this.paginate(items, file, context, lease, limit, action, snapshot.hash, targetHashes);
  }
}

const METHOD_BY_ACTION: Partial<Record<QueryAction, string>> = {
  definition: "textDocument/definition",
  type_definition: "textDocument/typeDefinition",
  implementation: "textDocument/implementation",
  references: "textDocument/references",
};

function capabilityFor(action: QueryAction, language: LanguageId): string | undefined {
  void language;
  switch (action) {
    case "definition":
      return "definitionProvider";
    case "type_definition":
      return "typeDefinitionProvider";
    case "implementation":
      return "implementationProvider";
    case "references":
      return "referencesProvider";
    default:
      return undefined;
  }
}

function hasCapability(capabilities: Record<string, unknown>, name: string): boolean {
  const value = capabilities[name];
  return value === true || (typeof value === "object" && value !== null);
}

function normalizeLocations(value: unknown): Array<{ uri: string; range: Range }> {
  const list = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const locations: Array<{ uri: string; range: Range }> = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    if (typeof entry.uri === "string" && isRange(entry.range)) {
      locations.push({ uri: entry.uri, range: entry.range });
      continue;
    }
    if (typeof entry.targetUri === "string" && isRange(entry.targetSelectionRange ?? entry.targetRange)) {
      const range = ifRange(entry.targetSelectionRange) ?? ifRange(entry.targetRange);
      if (range !== undefined) locations.push({ uri: entry.targetUri, range });
    }
  }
  return locations;
}

function isRange(value: unknown): value is Range {
  if (!isRecord(value)) return false;
  return isPosition(value.start) && isPosition(value.end);
}

function ifRange(value: unknown): Range | undefined {
  return isRange(value) ? value : undefined;
}

function isPosition(value: unknown): value is { line: number; character: number } {
  return (
    isRecord(value) &&
    typeof value.line === "number" &&
    typeof value.character === "number" &&
    Number.isInteger(value.line) &&
    Number.isInteger(value.character)
  );
}

function formatItem(item: QueryItem): string {
  return item.text;
}

function isQueryItem(value: unknown): value is QueryItem {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.line === "number" &&
    typeof value.column === "number" &&
    typeof value.text === "string"
  );
}

function itemFromLine(line: string): QueryItem {
  const match = /^(?:\[external\] )?(.*):(\d+):(\d+)(?: \[utf-16\])?$/.exec(line);
  if (match === null) return { path: line, line: 0, column: 0, text: line };
  return {
    path: match[1] ?? line,
    line: Number(match[2]),
    column: Number(match[3]),
    text: line,
    ...(line.startsWith("[external] ") ? { external: true } : {}),
    ...(line.endsWith(" [utf-16]") ? { encoding: "utf-16" as const } : {}),
  };
}

function documentSymbolItems(
  result: unknown,
  file: ResolvedFile,
  snapshot: FileSnapshot,
  context: QueryContext,
): QueryItem[] {
  const items: QueryItem[] = [];
  const list = Array.isArray(result) ? result : [];
  const walk = (symbols: unknown[], depth: number): void => {
    for (const symbol of symbols) {
      if (!isRecord(symbol) || typeof symbol.name !== "string") continue;
      const range = ifRange(symbol.selectionRange) ?? ifRange(symbol.range);
      const kind = typeof symbol.kind === "number" ? kindName(symbol.kind) : "symbol";
      const safeName = sanitize(symbol.name);
      if (range !== undefined) {
        const location = convertLocation(file.uri, range.start, context, snapshot);
        items.push({
          path: location.path,
          line: location.line,
          column: location.column,
          text: `${"  ".repeat(Math.min(depth, 8))}${safeName} [${kind}] ${location.path}:${location.line}:${location.column}${location.encoding === undefined ? "" : " [utf-16]"}`,
          ...(location.encoding === undefined ? {} : { encoding: location.encoding }),
          name: safeName,
          kind,
          depth: Math.min(depth, 8),
        });
      }
      if (Array.isArray(symbol.children) && depth < 8) walk(symbol.children, depth + 1);
    }
  };
  walk(list, 0);
  void snapshot;
  return items;
}

function workspaceSymbolItems(
  result: unknown,
  snapshot: FileSnapshot,
  context: QueryContext,
): QueryItem[] {
  const items: QueryItem[] = [];
  const list = Array.isArray(result) ? result : [];
  for (const symbol of list) {
    if (!isRecord(symbol) || typeof symbol.name !== "string") continue;
    const kind = typeof symbol.kind === "number" ? kindName(symbol.kind) : "symbol";
    const safeName = sanitize(symbol.name);
    const location = symbol.location;
    if (isRecord(location) && typeof location.uri === "string" && isRange(location.range)) {
      const target = convertLocation(location.uri, location.range.start, context, snapshot);
      items.push({
        path: target.path,
        line: target.line,
        column: target.column,
        text: `${safeName} [${kind}] ${target.path}:${target.line}:${target.column}${target.encoding === undefined ? "" : " [utf-16]"}`,
        ...(target.encoding === undefined ? {} : { encoding: target.encoding }),
        name: safeName,
        kind,
      });
    } else {
      items.push({ path: "", line: 0, column: 0, text: `${safeName} [${kind}] (unresolved)` });
    }
  }
  void snapshot;
  return items;
}

interface ConvertedLocation {
  path: string;
  line: number;
  column: number;
  encoding?: "utf-16";
}

function convertLocation(
  uri: string,
  start: { line: number; character: number },
  context: QueryContext,
  inputSnapshot: FileSnapshot,
): ConvertedLocation {
  const targetPath = safePath(uri);
  const path = sanitize(targetPath === undefined ? uri : displayPath(context.worktreeRoot, targetPath));
  const line = start.line + 1;
  if (targetPath !== undefined && targetPath === inputSnapshot.path) {
    const text = lineText(inputSnapshot.text, line);
    if (text !== undefined) {
      const converted = utf16ToCodePointColumn(text, start.character);
      if (converted.ok) return { path, line, column: converted.character };
    }
  }
  return { path, line, column: start.character + 1, encoding: "utf-16" };
}

function formatDiagnostic(
  diagnostic: LspDiagnostic,
  file: ResolvedFile,
  snapshot: FileSnapshot,
  context: QueryContext,
): QueryItem {
  const line = diagnostic.range.start.line + 1;
  const text = lineText(snapshot.text, line);
  let column = diagnostic.range.start.character + 1;
  let encoding: "utf-16" | undefined;
  if (text !== undefined) {
    const converted = utf16ToCodePointColumn(text, diagnostic.range.start.character);
    if (converted.ok) column = converted.character;
    else encoding = "utf-16";
  } else {
    encoding = "utf-16";
  }
  const severity = severityName(diagnostic.severity);
  const code = diagnostic.code === undefined ? "" : `(${sanitize(String(diagnostic.code))})`;
  const source = diagnostic.source === undefined ? "" : `${sanitize(diagnostic.source)}: `;
  const path = sanitize(displayPath(context.worktreeRoot, file.path));
  return {
    path,
    line,
    column,
    text: `${path}:${line}:${column} ${severity} ${source}${sanitize(diagnostic.message)}${code}${encoding === undefined ? "" : " [utf-16]"}`,
    ...(encoding === undefined ? {} : { encoding }),
    severity: severity === "error" || severity === "warning" || severity === "info" || severity === "hint" ? severity : "diagnostic",
    ...(diagnostic.code === undefined ? {} : { code: sanitize(String(diagnostic.code)) }),
    message: sanitize(diagnostic.message),
  };
}

function hoverText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return sanitize(value);
  if (Array.isArray(value)) return value.map(hoverText).filter((part) => part.length > 0).join("\n");
  if (isRecord(value)) {
    if (typeof value.value === "string") return sanitize(value.value);
    if (typeof value.contents === "string") return sanitize(value.contents);
    if (Array.isArray(value.contents) || (typeof value.contents === "object" && value.contents !== null)) {
      return hoverText(value.contents);
    }
  }
  return "";
}

function sanitize(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex -- 清除不可信 ANSI/CSI 控制序列
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex -- 清除不可信控制字符
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
}

function severityName(severity: number | undefined): string {
  switch (severity) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "info";
    case 4:
      return "hint";
    default:
      return "diagnostic";
  }
}

const SYMBOL_KINDS: Readonly<Record<number, string>> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enum-member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type-parameter",
};

function kindName(kind: number): string {
  return SYMBOL_KINDS[kind] ?? "symbol";
}

function safePath(uri: string): string | undefined {
  try {
    return fromFileUri(uri);
  } catch {
    return undefined;
  }
}

function clipLine(text: string, maxBytes: number): string {
  const bounded = boundText(text, maxBytes);
  return bounded.text.replace("\n[truncated]", "…");
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return DEFAULT_LIMIT;
  return limit;
}

function error(status: Status, code: string, message: string, retryable = false): QueryResponse {
  const safe = sanitize(message);
  return { status, content: safe, code, message: safe, retryable, items: [] };
}

function fromManagerError(errorValue: { code: ManagerErrorCode; message: string; retryable: boolean }): QueryResponse {
  const status: Status =
    errorValue.code === "E_BUSY" || errorValue.code === "E_UNAVAILABLE"
      ? "pending"
      : errorValue.code === "E_CANCELLED"
        ? "cancelled"
        : errorValue.code === "E_TIMEOUT"
          ? "timeout"
          : errorValue.code === "E_DENIED" || errorValue.code === "E_TRUST"
            ? "denied"
            : errorValue.code === "E_NOT_FOUND"
              ? "unavailable"
              : "error";
  const safe = sanitize(errorValue.message);
  return {
    status,
    content: safe,
    code: errorValue.code,
    message: safe,
    retryable: errorValue.retryable,
    items: [],
  };
}

function fromProtocolError(caught: unknown): QueryResponse {
  if (caught instanceof Error && "code" in caught) {
    if (caught.code === "E_TIMEOUT") return error("timeout", "E_TIMEOUT", caught.message, true);
    if (caught.code === "E_CANCELLED") return error("cancelled", "E_CANCELLED", caught.message);
    if (caught.code === "E_DISPOSED") return error("error", "E_DISPOSED", caught.message);
  }
  return error("error", "E_PROTOCOL", caught instanceof Error ? caught.message : String(caught));
}


