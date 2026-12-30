import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { basename } from "node:path";
import type { Logger } from "vscode-jsonrpc";
import { NullLogger } from "vscode-jsonrpc/node";
import { adapterFor } from "../adapters/registry.js";
import { clearResolutionCache } from "../adapters/resolve.js";
import { isRecord } from "./guards.js";
import { resolveServer } from "../adapters/resolve.js";
import type { EffectiveConfig, JsonValue, LanguageId } from "../config.js";
import { canonicalize, toFileUri } from "../core/paths.js";
import { ManagedProcess, spawnManaged, terminateProcessGroup, whitelistedEnv } from "../platform/process.js";
import { checkJava } from "../platform/java.js";
import { allocateDataDir, reclaimStaleDataDirs, writeDataDirLock, type DataDirLease } from "../platform/jdtls-data.js";
import { ProtocolClient, ProtocolError } from "../protocol/client.js";

export type ServerState = "STARTING" | "INITIALIZING" | "READY" | "STOPPING" | "STOPPED" | "FAILED";

export type ManagerErrorCode =
  | "E_BUSY"
  | "E_START"
  | "E_TIMEOUT"
  | "E_CANCELLED"
  | "E_UNAVAILABLE"
  | "E_DISPOSED"
  | "E_DENIED"
  | "E_TRUST"
  | "E_CONFIG"
  | "E_NOT_FOUND"
  | "E_PROTOCOL";

export class ManagerError extends Error {
  readonly code: ManagerErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(code: ManagerErrorCode, message: string, retryable = false, retryAfterMs?: number) {
    super(message);
    this.name = "ManagerError";
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface AcquireRequest {
  language: LanguageId;
  root: string;
  worktreeRoot: string;
  config: EffectiveConfig;
  trusted: boolean;
}

export interface ServerView {
  readonly key: string;
  readonly language: LanguageId;
  readonly root: string;
  readonly worktreeRoot: string;
  readonly generation: number;
  readonly pid: number;
  readonly client: ProtocolClient;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly initializationOptions: JsonValue | undefined;
  /** DocumentStore 在关闭前发送 didClose 等清理。 */
  readonly beforeStop: Set<() => void | Promise<void>>;
  onDiagnostics(listener: (params: unknown) => void): () => void;
  isAlive(): boolean;
}

export interface Lease {
  readonly key: string;
  readonly generation: number;
  readonly server: ServerView;
  release(): void;
}

export type AcquireResult = { ok: true; lease: Lease } | { ok: false; error: ManagerError };

export interface ManagerOptions {
  ownerId: string;
  agentDir: string;
  maxActive?: number;
  startupTimeoutMs?: number;
  javaStartupTimeoutMs?: number;
  idleTimeoutMs?: number;
  idleCheckMs?: number;
  reloadDrainTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
}

export interface ServerStatus {
  key: string;
  language: LanguageId;
  root: string;
  generation: number;
  state: ServerState;
  pid: number | undefined;
  leaseCount: number;
  startedAt: number;
  lastUsedAt: number;
  cleanupFailed: boolean;
}

interface Instance extends ServerView {
  state: ServerState;
  draining: boolean;
  drainWaiters: number;
  leaseCount: number;
  lastUsedAt: number;
  startedAt: number;
  process: ManagedProcess;
  dataDir: DataDirLease | undefined;
  cleanupFailed: boolean;
  stopPromise?: Promise<void>;
}

interface StartAttempt {
  key: string;
  controller: AbortController;
  waiters: number;
  promise: Promise<Instance>;
}

interface FailureRecord {
  count: number;
  nextAttemptAt: number;
  cooldownUntil: number;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const JAVA_STARTUP_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_IDLE_CHECK_MS = 30_000;
const DEFAULT_RELOAD_DRAIN_TIMEOUT_MS = 5_000;

const CLIENT_CAPABILITIES = {
  workspace: {
    workspaceFolders: true,
    configuration: true,
    symbol: {},
    workspaceEdit: { documentChanges: false },
  },
  textDocument: {
    synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
    hover: { contentFormat: ["plaintext", "markdown"] },
    definition: {},
    typeDefinition: {},
    implementation: {},
    references: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    publishDiagnostics: { versionSupport: true, relatedInformation: false },
    diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
  },
  window: { workDoneProgress: false },
  general: { positionEncodings: ["utf-16"] },
};

export class ServerManager {
  private readonly options: ManagerOptions;
  private readonly logger: Logger;
  private readonly instances = new Map<string, Instance>();
  private readonly attempts = new Map<string, StartAttempt>();
  private readonly failures = new Map<string, FailureRecord>();
  private readonly generations = new Map<string, number>();
  private readonly orphans: ServerStatus[] = [];
  private readonly orphanByKey = new Map<string, ServerStatus>();
  private reserved = 0;
  private disposed = false;
  private startChain: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;
  private idleRunning = false;
  private javaReclaimDone = false;

  constructor(options: ManagerOptions) {
    this.options = options;
    this.logger = options.logger ?? NullLogger;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const idleCheckMs = options.idleCheckMs ?? DEFAULT_IDLE_CHECK_MS;
    if (idleTimeoutMs > 0 && idleCheckMs > 0) {
      this.idleTimer = setInterval(() => {
        void this.evictIdle(idleTimeoutMs);
      }, idleCheckMs);
      this.idleTimer.unref();
    }
  }

  async acquire(request: AcquireRequest, signal?: AbortSignal): Promise<AcquireResult> {
    if (this.disposed) return { ok: false, error: new ManagerError("E_DISPOSED", "server manager disposed") };
    if (isAborted(signal)) return { ok: false, error: cancelled() };
    this.reclaimDeadOrphans();
    const key = this.serverKey(request);
    if (this.blockOrphan(key)) {
      return { ok: false, error: new ManagerError("E_BUSY", "previous server process group is not reaped") };
    }
    const existing = this.instances.get(key);
    if (existing !== undefined && existing.state === "READY" && !existing.draining) {
      return { ok: true, lease: this.makeLease(existing) };
    }
    if (existing !== undefined && (existing.state === "STOPPING" || existing.draining)) {
      const waited = await this.waitForStop(existing, signal);
      if (waited === "cancelled") return { ok: false, error: cancelled() };
      if (waited === "timeout") {
        return { ok: false, error: new ManagerError("E_BUSY", "previous server generation is still stopping") };
      }
      if (isAborted(signal)) return { ok: false, error: cancelled() };
      if (this.blockOrphan(key)) {
        return { ok: false, error: new ManagerError("E_BUSY", "previous server process group is not reaped") };
      }
      const current = this.instances.get(key);
      if (current !== undefined && current.state === "READY" && !current.draining) {
        return { ok: true, lease: this.makeLease(current) };
      }
    }
    const failure = this.failures.get(key);
    const now = Date.now();
    if (failure !== undefined) {
      if (failure.cooldownUntil > now) {
        return {
          ok: false,
          error: new ManagerError("E_UNAVAILABLE", "server failed repeatedly; retry later", true, failure.cooldownUntil - now),
        };
      }
      if (failure.nextAttemptAt > now) {
        return {
          ok: false,
          error: new ManagerError("E_UNAVAILABLE", "server is cooling down", true, failure.nextAttemptAt - now),
        };
      }
    }
    const attempt = this.startAttempt(key, request);
    return this.waitForAttempt(attempt, signal);
  }

  async reload(request: AcquireRequest, signal?: AbortSignal): Promise<AcquireResult> {
    clearResolutionCache();
    this.reclaimDeadOrphans();
    const key = this.serverKey(request);
    if (isAborted(signal)) {
      return { ok: false, error: cancelled() };
    }
    if (this.blockOrphan(key)) {
      return { ok: false, error: new ManagerError("E_BUSY", "previous server process group is not reaped") };
    }
    const existing = this.instances.get(key);
    if (existing !== undefined) {
      if (existing.state === "READY") {
        existing.drainWaiters += 1;
        existing.draining = true;
        const drained = await this.waitForLeases(existing, signal);
        if (drained === "cancelled" || isAborted(signal)) {
          this.releaseDrain(existing);
          return { ok: false, error: cancelled() };
        }
      }
      await this.stopInstance(existing, "reload");
      if (isAborted(signal)) return { ok: false, error: cancelled() };
    }
    return this.acquire(request, signal);
  }

  status(): ServerStatus[] {
    const active = [...this.instances.values()].map((instance) => ({
      key: instance.key,
      language: instance.language,
      root: instance.root,
      generation: instance.generation,
      state: instance.state,
      pid: instance.pid,
      leaseCount: instance.leaseCount,
      startedAt: instance.startedAt,
      lastUsedAt: instance.lastUsedAt,
      cleanupFailed: instance.cleanupFailed,
    }));
    return [...active, ...this.orphans];
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.idleTimer);
    const attempts = [...this.attempts.values()];
    for (const attempt of attempts) attempt.controller.abort();
    await Promise.allSettled(attempts.map((attempt) => attempt.promise));
    const stopping = [...this.instances.values()];
    await Promise.allSettled(stopping.map((instance) => this.stopInstance(instance, "dispose")));
    await Promise.allSettled(stopping.map((instance) => instance.stopPromise).filter((promise): promise is Promise<void> => promise !== undefined));
  }

  private serverKey(request: AcquireRequest): string {
    const configured = request.config.server[request.language];
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          command: configured?.command,
          env: configured?.env,
          initializationOptions: configured?.initializationOptions,
          javaHome: configured?.javaHome,
          masonBin: request.config.user.masonBin,
          systemPathDirs: request.config.user.systemPathDirs,
          trusted: request.trusted,
        }),
      )
      .digest("hex")
      .slice(0, 12);
    return `${this.options.ownerId}\0${request.root}\0${request.language}\0${fingerprint}`;
  }

  private startAttempt(key: string, request: AcquireRequest): StartAttempt {
    const existing = this.attempts.get(key);
    if (existing !== undefined) return existing;
    const controller = new AbortController();
    const deferred = Promise.withResolvers<Instance>();
    const attempt: StartAttempt = { key, controller, waiters: 0, promise: deferred.promise };
    this.attempts.set(key, attempt);
    void this.enqueueStart(() => this.startServer(key, request, controller.signal)).then(
      (instance) => {
        this.failures.delete(key);
        deferred.resolve(instance);
      },
      (error: unknown) => {
        if (isRetryableStartFailure(error)) this.recordFailure(key);
        deferred.reject(error);
      },
    ).then(
      () => this.attempts.delete(key),
      () => this.attempts.delete(key),
    );
    return attempt;
  }

  private enqueueStart<T>(task: () => Promise<T>): Promise<T> {
    const run = this.startChain.then(task, task);
    this.startChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private waitForAttempt(attempt: StartAttempt, signal: AbortSignal | undefined): Promise<AcquireResult> {
    const { promise, resolve } = Promise.withResolvers<AcquireResult>();
    if (signal?.aborted === true) return Promise.resolve({ ok: false, error: cancelled() });
    let settled = false;
    const cleanup = (): void => {
      attempt.waiters--;
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (attempt.waiters === 0) attempt.controller.abort();
      resolve({ ok: false, error: cancelled() });
    };
    attempt.waiters++;
    signal?.addEventListener("abort", onAbort, { once: true });
    attempt.promise.then(
      (instance) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ ok: true, lease: this.makeLease(instance) });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ ok: false, error: toManagerError(error) });
      },
    );
    return promise;
  }

  private makeLease(instance: Instance): Lease {
    instance.leaseCount++;
    instance.lastUsedAt = Date.now();
    let released = false;
    return {
      key: instance.key,
      generation: instance.generation,
      server: instance,
      release: () => {
        if (released) return;
        released = true;
        instance.leaseCount = Math.max(0, instance.leaseCount - 1);
        instance.lastUsedAt = Date.now();
      },
    };
  }

  private async startServer(key: string, request: AcquireRequest, signal: AbortSignal): Promise<Instance> {
    if (this.disposed) throw new ManagerError("E_DISPOSED", "server manager disposed");
    if (isAborted(signal)) throw cancelled();
    let slotReserved = false;
    let processHandle: ManagedProcess | undefined;
    let client: ProtocolClient | undefined;
    let dataDir: DataDirLease | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await this.reserveSlot();
      slotReserved = true;
      if (isAborted(signal)) throw cancelled();
      const adapter = adapterFor(request.language);
      const resolved = await resolveServer({
        language: request.language,
        worktreeRoot: request.worktreeRoot,
        config: request.config,
        trusted: request.trusted,
        agentDir: this.options.agentDir,
        ...(this.options.env === undefined ? {} : { env: this.options.env }),
      });
      if (isAborted(signal)) throw cancelled();
      if (!resolved.ok) throw new ManagerError(resolved.code, resolved.message, resolved.code === "E_NOT_FOUND");

      const configured = request.config.server[request.language];
      this.logger.info(`starting ${request.language}: ${resolved.value.execPath} ${resolved.value.args.join(" ")} (${resolved.value.source})`);
      const currentTarget = await canonicalize(resolved.value.execPath);
      if (isAborted(signal)) throw cancelled();
      if (currentTarget !== resolved.value.path) {
        throw new ManagerError("E_DENIED", "language server executable changed after validation");
      }
      const env = whitelistedEnv(this.options.env ?? process.env, configured?.env);
      let args = [...resolved.value.args];

      if (request.language === "java") {
        if (!this.javaReclaimDone) {
          this.javaReclaimDone = true;
          await reclaimStaleDataDirs(this.options.agentDir).catch(() => []);
        }
        const javaHome = configured?.javaHome;
        const java = await checkJava(javaHome, adapter.lowestServerJava ?? 21);
        if (!java.ok) throw new ManagerError("E_CONFIG", java.message);
        if (java.javaHome !== undefined) {
          env.JAVA_HOME = java.javaHome;
          env.PATH = `${java.javaHome}/bin:${env.PATH ?? ""}`;
        }
        dataDir = await allocateDataDir(this.options.agentDir, key).catch((error: unknown) => {
          throw new ManagerError("E_BUSY", error instanceof Error ? error.message : String(error));
        });
        if (!args.includes("-data") && !args.some((arg) => arg.startsWith("-data="))) {
          args = [...args, "-data", dataDir.dir];
        }
      }
      if (isAborted(signal)) throw cancelled();

      const abort = new AbortController();
      onAbort = (): void => abort.abort();
      if (isAborted(signal)) abort.abort();
      else signal.addEventListener("abort", onAbort, { once: true });

      processHandle = spawnManaged({ command: resolved.value.execPath, args, cwd: request.root, env });
      let stderrTail = "";
      processHandle.child.stderr?.setEncoding("utf8");
      processHandle.child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-8192);
      });
      processHandle.child.once("exit", (code, signal) => {
        if (code !== 0 && stderrTail.length > 0) {
          this.logger.warn(`[${request.language}] exited code=${code ?? "null"} signal=${signal ?? "null"} stderrBytes=${stderrTail.length}`);
        }
      });
      if (request.language === "java" && dataDir !== undefined) {
        await writeDataDirLock(dataDir.dir, processHandle.pid).catch(() => undefined);
      }
      if (isAborted(signal)) throw cancelled();
      const serverProcess = processHandle;
      const diagnosticListeners = new Set<(params: unknown) => void>();
      const bufferedDiagnostics: unknown[] = [];
      client = ProtocolClient.connect(serverProcess.child.stdout!, serverProcess.child.stdin!, {
        defaultTimeoutMs: this.startupTimeout(request.language),
        logger: this.logger,
        handlers: {
          workspaceFolders: () => [{ uri: toFileUri(request.root), name: basename(request.root) }],
          configuration: (section) => configurationFor(configured?.initializationOptions, section, request.language),
          logMessage: (type, message) => {
            this.logger.info(`[${request.language}] ${type}: ${message.slice(0, 500)}`);
          },
          diagnostics: (params) => {
            if (diagnosticListeners.size === 0) {
              bufferedDiagnostics.push(params);
              if (bufferedDiagnostics.length > 64) bufferedDiagnostics.shift();
              return;
            }
            for (const listener of diagnosticListeners) listener(params);
          },
        },
      });

      const timeoutMs = this.startupTimeout(request.language);
      let init: unknown;
      const spawnFailure = new Promise<never>((_, reject) => {
        serverProcess.child.once("error", (error: Error) => reject(new ManagerError("E_START", error.message)));
      });
      if (isAborted(signal)) throw cancelled();
      try {
        init = await Promise.race([
          client.request<{ capabilities?: unknown; serverInfo?: unknown }>(
            "initialize",
            {
              processId: process.pid,
              clientInfo: { name: "pi-lsp", version: "0.1.0" },
              rootUri: toFileUri(request.root),
              workspaceFolders: [{ uri: toFileUri(request.root), name: basename(request.root) }],
              capabilities: CLIENT_CAPABILITIES,
              ...(configured?.initializationOptions === undefined
                ? {}
                : { initializationOptions: configured.initializationOptions }),
            },
            { timeoutMs, signal: abort.signal },
          ),
          spawnFailure,
        ]).finally(() => {
          if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
        });
      } catch (error) {
        if (error instanceof ProtocolError && (error.code === "E_TIMEOUT" || error.code === "E_CANCELLED")) throw error;
        throw new ManagerError("E_START", error instanceof Error ? error.message : String(error));
      }
      if (!isRecord(init) || !isRecord(init.capabilities)) {
        throw new ManagerError("E_PROTOCOL", "initialize response has no capabilities", false);
      }
      if (isAborted(signal)) throw cancelled();
      await client.notify("initialized", {});
      if (configured?.initializationOptions !== undefined) {
        await client
          .notify("workspace/didChangeConfiguration", { settings: configured.initializationOptions })
          .catch(() => undefined);
      }
      if (isAborted(signal)) throw cancelled();
      const generation = (this.generations.get(key) ?? 0) + 1;
      this.generations.set(key, generation);
      const instance: Instance = {
        key,
        language: request.language,
        root: request.root,
        worktreeRoot: request.worktreeRoot,
        generation,
        pid: serverProcess.pid,
        client,
        capabilities: init.capabilities,
        initializationOptions: configured?.initializationOptions,
        beforeStop: new Set(),
        onDiagnostics: (listener) => {
          diagnosticListeners.add(listener);
          if (bufferedDiagnostics.length > 0) {
            const replay = bufferedDiagnostics.splice(0);
            for (const params of replay) listener(params);
          }
          return () => diagnosticListeners.delete(listener);
        },
        isAlive: () => instance.state === "READY" && this.instances.get(key) === instance,
        state: "READY",
        draining: false,
        drainWaiters: 0,
        leaseCount: 0,
        lastUsedAt: Date.now(),
        startedAt: Date.now(),
        process: serverProcess,
        dataDir,
        cleanupFailed: false,
      };
      const current = this.instances.get(key);
      if (current !== undefined && current.state !== "STOPPED") {
        throw new ManagerError("E_BUSY", "server generation already exists");
      }
      this.instances.set(key, instance);
      client.onClose(() => this.handleUnexpectedClose(instance));
      client.onFatal(() => this.handleUnexpectedClose(instance));
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      return instance;
    } catch (error) {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      if (client !== undefined) client.dispose();
      let clean = true;
      if (processHandle !== undefined) {
        const terminated = await terminateProcessGroup(processHandle).catch(() => ({ clean: false, forced: true }));
        clean = terminated.clean;
      }
      if (dataDir !== undefined && clean) await dataDir.release().catch(() => undefined);
      if (clean) {
        if (slotReserved) this.reserved = Math.max(0, this.reserved - 1);
      } else if (processHandle !== undefined) {
        this.recordOrphan({
          key,
          language: request.language,
          root: request.root,
          generation: this.generations.get(key) ?? 0,
          state: "STOPPED",
          pid: processHandle.pid,
          leaseCount: 0,
          startedAt: Date.now(),
          lastUsedAt: Date.now(),
          cleanupFailed: true,
        });
      }
      throw toManagerError(error);
    }
  }

  private startupTimeout(language: LanguageId): number {
    return language === "java"
      ? this.options.javaStartupTimeoutMs ?? JAVA_STARTUP_TIMEOUT_MS
      : this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  }

  private async reserveSlot(): Promise<void> {
    this.reclaimDeadOrphans();
    const max = this.options.maxActive ?? 2;
    for (;;) {
      if (this.reserved < max) {
        this.reserved++;
        return;
      }
      const victim = [...this.instances.values()]
        .filter((instance) => instance.state === "READY" && instance.leaseCount === 0)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (victim === undefined) {
        throw new ManagerError("E_BUSY", `maximum active language servers reached (${max})`);
      }
      await this.stopInstance(victim, "evict");
    }
  }

  private stopInstance(instance: Instance, reason: string): Promise<void> {
    if (instance.stopPromise !== undefined) return instance.stopPromise;
    if (instance.state === "STOPPING" || instance.state === "STOPPED") return Promise.resolve();
    instance.stopPromise = this.stopInstanceNow(instance, reason);
    return instance.stopPromise;
  }

  private async stopInstanceNow(instance: Instance, reason: string): Promise<void> {
    if (instance.state === "STOPPING" || instance.state === "STOPPED") {
      this.clearDraining(instance);
      return;
    }
    instance.state = "STOPPING";
    this.clearDraining(instance);
    this.logger.info(`stopping ${instance.language} server (${reason}) generation ${instance.generation}`);
    await this.runStopHooks(instance);
    await this.tryGracefulShutdown(instance);
    const terminated = await terminateProcessGroup(instance.process).catch(() => ({ clean: false, forced: true }));
    instance.client.dispose();
    if (terminated.clean) {
      await instance.dataDir?.release().catch(() => undefined);
      this.reserved = Math.max(0, this.reserved - 1);
      instance.state = "STOPPED";
      if (this.instances.get(instance.key) === instance) this.instances.delete(instance.key);
    } else {
      instance.cleanupFailed = true;
      instance.state = "STOPPED";
      if (this.instances.get(instance.key) === instance) this.instances.delete(instance.key);
      this.recordOrphan({
        key: instance.key,
        language: instance.language,
        root: instance.root,
        generation: instance.generation,
        state: "STOPPED",
        pid: instance.pid,
        leaseCount: 0,
        startedAt: instance.startedAt,
        lastUsedAt: instance.lastUsedAt,
        cleanupFailed: true,
      });
    }
  }

  private async runStopHooks(instance: Instance): Promise<void> {
    for (const hook of instance.beforeStop) {
      await Promise.race([
        Promise.resolve()
          .then(() => hook())
          .catch(() => undefined),
        delay(2_000).then(() => undefined),
      ]);
    }
  }

  private async tryGracefulShutdown(instance: Instance): Promise<void> {
    await instance.client.request("shutdown", null, { timeoutMs: 2_000 }).catch(() => undefined);
    await instance.client.notify("exit", null).catch(() => undefined);
    await instance.process.waitExit(1_000);
  }

  private handleUnexpectedClose(instance: Instance): void {
    if (instance.state !== "READY") return;
    instance.state = "STOPPING";
    this.clearDraining(instance);
    this.recordFailure(instance.key);
    instance.stopPromise = this.cleanupCrashed(instance);
  }

  private async cleanupCrashed(instance: Instance): Promise<void> {
    await this.runStopHooks(instance);
    const terminated = await terminateProcessGroup(instance.process).catch(() => ({ clean: false, forced: true }));
    instance.client.dispose();
    instance.state = "STOPPED";
    if (this.instances.get(instance.key) === instance) this.instances.delete(instance.key);
    if (terminated.clean) {
      await instance.dataDir?.release().catch(() => undefined);
      this.reserved = Math.max(0, this.reserved - 1);
      return;
    }
    instance.cleanupFailed = true;
    this.recordOrphan({
      key: instance.key,
      language: instance.language,
      root: instance.root,
      generation: instance.generation,
      state: "STOPPED",
      pid: instance.pid,
      leaseCount: 0,
      startedAt: instance.startedAt,
      lastUsedAt: instance.lastUsedAt,
      cleanupFailed: true,
    });
  }

  private recordFailure(key: string): void {
    const now = Date.now();
    const previous = this.failures.get(key) ?? { count: 0, nextAttemptAt: 0, cooldownUntil: 0 };
    const count = previous.count + 1;
    const backoff = count <= 3 ? 1_000 * 2 ** (count - 1) : 4_000;
    this.failures.set(key, {
      count,
      nextAttemptAt: now + backoff,
      cooldownUntil: count >= 4 ? now + 60_000 : 0,
    });
  }

  private recordOrphan(status: ServerStatus): void {
    this.orphans.push(status);
    this.orphanByKey.set(status.key, status);
  }

  private reclaimDeadOrphans(): void {
    for (const [key, orphan] of this.orphanByKey) {
      if (orphan.pid !== undefined && groupAlive(orphan.pid)) continue;
      this.orphanByKey.delete(key);
      const index = this.orphans.indexOf(orphan);
      if (index !== -1) this.orphans.splice(index, 1);
      this.reserved = Math.max(0, this.reserved - 1);
    }
  }

  private blockOrphan(key: string): boolean {
    this.reclaimDeadOrphans();
    return this.orphanByKey.has(key);
  }

  private async waitForStop(
    instance: Instance,
    signal: AbortSignal | undefined,
  ): Promise<"stopped" | "timeout" | "cancelled"> {
    const deadline = Date.now() + 30_000;
    while (instance.state === "STOPPING" || instance.draining) {
      if (isAborted(signal)) return "cancelled";
      if (Date.now() >= deadline) return "timeout";
      await delay(25);
    }
    return "stopped";
  }

  private releaseDrain(instance: Instance): void {
    instance.drainWaiters = Math.max(0, instance.drainWaiters - 1);
    if (instance.drainWaiters === 0) instance.draining = false;
  }

  private clearDraining(instance: Instance): void {
    instance.draining = false;
    instance.drainWaiters = 0;
  }

  private async waitForLeases(
    instance: Instance,
    signal: AbortSignal | undefined,
  ): Promise<"drained" | "timeout" | "cancelled"> {
    const timeoutMs = this.options.reloadDrainTimeoutMs ?? DEFAULT_RELOAD_DRAIN_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (isAborted(signal)) return "cancelled";
      if (instance.leaseCount === 0 || instance.state !== "READY") return "drained";
      if (Date.now() >= deadline) {
        this.logger.warn(`reload drain timed out with ${instance.leaseCount} active lease(s); forcing stop`);
        return "timeout";
      }
      await delay(25);
    }
  }

  private async evictIdle(idleTimeoutMs: number): Promise<void> {
    if (this.idleRunning || this.disposed) return;
    this.idleRunning = true;
    try {
      for (const instance of Array.from(this.instances.values())) {
        if (this.disposed) return;
        if (this.instances.get(instance.key) !== instance) continue;
        if (instance.state !== "READY" || instance.draining || instance.leaseCount !== 0) continue;
        if (Date.now() - instance.lastUsedAt <= idleTimeoutMs) continue;
        await this.stopInstance(instance, "idle");
      }
    } finally {
      this.idleRunning = false;
    }
  }
}

function configurationFor(options: JsonValue | undefined, section: string | undefined, language: LanguageId): unknown {
  if (options === undefined) return null;
  if (section === undefined || section === language || section.startsWith(language)) return options;
  return null;
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

function cancelled(): ManagerError {
  return new ManagerError("E_CANCELLED", "request cancelled");
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isRetryableStartFailure(error: unknown): boolean {
  return (
    error instanceof ManagerError &&
    error.code !== "E_CANCELLED" &&
    error.code !== "E_DENIED" &&
    error.code !== "E_TRUST" &&
    error.code !== "E_NOT_FOUND" &&
    error.code !== "E_BUSY"
  );
}

function toManagerError(error: unknown): ManagerError {
  if (error instanceof ManagerError) return error;
  if (error instanceof ProtocolError) {
    if (error.code === "E_TIMEOUT") return new ManagerError("E_TIMEOUT", error.message, true);
    if (error.code === "E_CANCELLED") return cancelled();
    if (error.code === "E_DISPOSED") return new ManagerError("E_DISPOSED", error.message);
    return new ManagerError("E_PROTOCOL", error.message);
  }
  return new ManagerError("E_START", error instanceof Error ? error.message : String(error));
}
