import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolResultEvent,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { detectLanguage } from "../adapters/registry.js";
import {
  loadProjectConfig,
  loadUserConfig,
  mergeConfig,
  type ConfigDiagnostic,
  type EffectiveConfig,
  type LoadedConfig,
  type UserConfig,
} from "../config.js";
import { canonicalize, displayPath, isInside } from "../core/paths.js";
import { QueryService, type QueryAction, type QueryContext, type QueryResponse } from "../core/query.js";
import { buildDetails, buildPendingDetails } from "../core/result-details.js";
import { HARD_OUTPUT_BYTES, SnapshotPager, boundText } from "../core/result.js";
import { ServerManager } from "../core/server-manager.js";
import { MutationBatcher, extractChangedPaths } from "./mutation.js";
import { renderLspCall, renderLspResult } from "./renderer.js";
import { countsFrom, describeDelta } from "./diagnostics-delta.js";

const LSP_TOOL = "lsp";
const MAX_DIAGNOSTIC_TEXT_BYTES = 2048;

export const LSP_PARAMETERS = Type.Object({
  action: Type.String({
    enum: [
      "definition",
      "type_definition",
      "implementation",
      "references",
      "hover",
      "document_symbols",
      "workspace_symbols",
      "diagnostics",
      "status",
      "reload",
      "page",
    ],
    description: "Read-only semantic query or diagnostics action.",
  }),
  file: Type.Optional(
    Type.String({
      description:
        "Workspace-relative file path. Required for definition, type_definition, implementation, references, hover, document_symbols, workspace_symbols, diagnostics, and reload; optional for status and page.",
    }),
  ),
  line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line." })),
  column: Type.Optional(Type.Integer({ minimum: 1, description: "1-based Unicode code point column." })),
  query: Type.Optional(Type.String({ description: "Symbol query for workspace_symbols." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Maximum returned items (1-100)." })),
  cursor: Type.Optional(Type.String({ description: "Cursor from a previous truncated result." })),
});

export type LspToolInput = Static<typeof LSP_PARAMETERS>;

export interface LspExtensionOptions {
  /** SDK/嵌入式显式启用；普通 Pi 启动不得自动启用。 */
  enabled?: boolean;
  agentDir?: string;
  createManager?: (options: ConstructorParameters<typeof ServerManager>[0]) => ServerManager;
  loadConfig?: (agentDir: string, worktreeRoot: string) => Promise<{ config: EffectiveConfig; diagnostics: ConfigDiagnostic[] }>;
}

interface OwnerState {
  id: string;
  runId: string;
  worktreeRoot: string;
  enabled: boolean;
  manager: ServerManager;
  query: QueryService;
  batcher: MutationBatcher;
  abort: AbortController;
  config: EffectiveConfig;
  trusted: boolean;
}

const ACTIONS = new Set<string>([
  "definition",
  "type_definition",
  "implementation",
  "references",
  "hover",
  "document_symbols",
  "workspace_symbols",
  "diagnostics",
  "status",
  "reload",
  "page",
]);

export function createLspExtension(options: LspExtensionOptions = {}): (pi: ExtensionAPI) => void {
  return (pi) => {
    const bridge = new Bridge(pi, options);
    bridge.register();
  };
}

class Bridge {
  private readonly pi: ExtensionAPI;
  private readonly options: LspExtensionOptions;
  private owner: OwnerState | undefined;
  private transition: Promise<void> = Promise.resolve();
  private epoch = 0;
  private compatMode = false;
  private readonly baselines = new Map<string, Map<string, number>>();
  private unreclaimedPids: number[] = [];

  constructor(pi: ExtensionAPI, options: LspExtensionOptions) {
    this.pi = pi;
    this.options = options;
  }

  register(): void {
    this.pi.registerTool({
      name: LSP_TOOL,
      label: "LSP",
      description:
        "Read-only language-server queries: definitions, references, hover, symbols, diagnostics, status, reload. Requires LSP to be enabled; language servers start lazily on the first query with a file.",
      parameters: LSP_PARAMETERS,
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: true, openWorldHint: false },
      renderCall: renderLspCall,
      renderResult: renderLspResult,
      prepareLoadout: () => {
        if (this.owner?.enabled === true) return undefined;
        return { hiddenDeclarations: [LSP_TOOL] };
      },
      execute: async (_toolCallId, params, signal, onUpdate, ctx) => this.execute(params, signal, onUpdate, ctx),
    });
    this.pi.registerCommand(LSP_TOOL, {
      description: "Enable, disable, or inspect the LSP tool (/lsp on|off|status)",
      handler: async (args, ctx) => this.command(args, ctx),
    });
    this.pi.registerFlag("lsp", {
      description: "Enable the LSP tool for this run",
      type: "boolean",
      default: false,
    });
    this.pi.on("session_start", async (event, ctx) => {
      await this.onSessionStart(event.reason, ctx);
    });
    this.pi.on("session_shutdown", async () => {
      await this.disable("session_shutdown");
    });
    this.pi.on("tool_result", async (event, ctx) => this.onToolResult(event, ctx));
  }

  private async command(args: string, ctx: ExtensionContext): Promise<void> {
    const command = args.trim().split(/\s+/)[0] ?? "status";
    if (command === "on") {
      const result = await this.enable(ctx);
      ctx.ui.notify(result.message, result.ok ? "info" : "warning");
      return;
    }
    if (command === "off") {
      const result = await this.disable("command");
      ctx.ui.notify(result.message, result.ok ? "info" : "warning");
      return;
    }
    if (command === "status") {
      if (this.owner?.enabled === true) {
        const statuses = this.owner.manager.status();
        ctx.ui.notify(
          statuses.length === 0
            ? "lsp enabled; no language servers running"
            : `lsp enabled; ${statuses.map((status) => `${status.language} ${status.state}`).join(", ")}`,
          "info",
        );
      } else {
        ctx.ui.notify(this.compatMode ? "lsp unavailable: incompatible Plan Mode detected" : "lsp disabled", "info");
      }
      return;
    }
    ctx.ui.notify("usage: /lsp on|off|status", "warning");
  }

  private async onSessionStart(reason: string, ctx: ExtensionContext): Promise<void> {
    await this.disable("session_shutdown");
    const sessionEpoch = this.epoch;
    this.compatMode = this.planModeDetected();
    if (this.compatMode) return;
    const flagEnabled = this.pi.getFlag("lsp") === true || process.argv.includes("--lsp");
    const explicit = this.options.enabled === true || (reason === "startup" && flagEnabled);
    let user: LoadedConfig<UserConfig> | undefined;
    if (!explicit) {
      user = await loadUserConfig(this.agentDir());
      if (user.config.enabled !== true) return;
    }
    await this.enable(ctx, user, sessionEpoch);
  }

  private async enable(
    ctx: ExtensionContext,
    user?: LoadedConfig<UserConfig>,
    sessionEpoch = this.epoch,
  ): Promise<{ ok: boolean; message: string }> {
    let outcome = { ok: false, message: "lsp enable failed" };
    await this.serialize(async () => {
      this.compatMode = this.planModeDetected();
      if (this.compatMode) {
        outcome = { ok: false, message: "lsp unavailable: incompatible Plan Mode detected" };
        return;
      }
      if (this.owner?.enabled === true) {
        outcome = { ok: true, message: "lsp already enabled" };
        return;
      }
      this.unreclaimedPids = this.unreclaimedPids.filter(aliveProcessGroup);
      if (this.unreclaimedPids.length > 0) {
        outcome = {
          ok: false,
          message: "lsp stays disabled: a previous language server process group could not be confirmed reaped",
        };
        return;
      }
      const worktreeRoot = await canonicalize(ctx.cwd);
      if (worktreeRoot === undefined) {
        outcome = { ok: false, message: "lsp cannot resolve the canonical workspace" };
        return;
      }
      const config = await this.loadConfig(worktreeRoot, user);
      if (sessionEpoch !== this.epoch) {
        outcome = { ok: false, message: "lsp enable superseded by a later lifecycle event" };
        return;
      }
      if (config.config.projectDisabled) {
        outcome = { ok: false, message: "lsp is disabled by project configuration" };
        return;
      }
      const ownerId = randomUUID();
      const manager = this.createManager(ownerId, worktreeRoot, config.config);
      const pager = new SnapshotPager();
      const query = new QueryService(manager, pager);
      const owner: OwnerState = {
        id: ownerId,
        runId: randomUUID(),
        worktreeRoot,
        enabled: true,
        manager,
        query,
        batcher: new MutationBatcher((paths, signal) => this.inspect(paths, signal)),
        abort: new AbortController(),
        config: config.config,
        trusted: ctx.isProjectTrusted(),
      };
      this.owner = owner;
      const active = this.pi.getActiveTools();
      if (!active.includes(LSP_TOOL)) this.pi.setActiveTools([...active, LSP_TOOL]);
      const warnings = config.diagnostics.length > 0 ? ` (${config.diagnostics.length} config warning(s))` : "";
      outcome = { ok: true, message: `lsp enabled at ${worktreeRoot}${warnings}` };
    });
    return outcome;
  }

  private async disable(reason: string): Promise<{ ok: boolean; message: string }> {
    this.epoch += 1;
    let outcome = { ok: true, message: "lsp disabled" };
    await this.serialize(async () => {
      const owner = this.owner;
      if (owner === undefined) return;
      owner.enabled = false;
      owner.abort.abort();
      owner.batcher.dispose();
      owner.query.dispose();
      this.baselines.clear();
      this.removeActiveTool();
      const beforeDispose = owner.manager.status().filter((status) => status.cleanupFailed && status.pid !== undefined);
      this.unreclaimedPids = [...this.unreclaimedPids, ...beforeDispose.map((status) => status.pid as number)];
      await owner.manager.dispose();
      for (const status of owner.manager.status()) {
        if (status.cleanupFailed && status.pid !== undefined) this.unreclaimedPids.push(status.pid);
      }
      this.unreclaimedPids = [...new Set(this.unreclaimedPids)].filter(aliveProcessGroup);
      const failed = this.unreclaimedPids.length > 0;
      this.owner = undefined;
      if (failed) outcome = { ok: false, message: `lsp disabled; cleanup failed (${reason})` };
    });
    return outcome;
  }

  private removeActiveTool(): void {
    const active = this.pi.getActiveTools();
    if (!active.includes(LSP_TOOL)) return;
    this.pi.setActiveTools(active.filter((name) => name !== LSP_TOOL));
  }

  private async execute(
    params: LspToolInput,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void) | undefined,
    ctx: ExtensionContext,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean }> {
    const owner = this.owner;
    if (owner === undefined || !owner.enabled) {
      return textResult("lsp is disabled; run /lsp on first", true);
    }
    if (!this.pi.getActiveTools().includes(LSP_TOOL)) {
      return textResult("lsp tool is not active; run /lsp on", true);
    }
    if (!ctx.isProjectTrusted()) {
      return textResult("lsp is unavailable for an untrusted project", true);
    }
    const worktreeRoot = await canonicalize(ctx.cwd);
    if (worktreeRoot === undefined || worktreeRoot !== owner.worktreeRoot) {
      return textResult("lsp is bound to a different workspace; reload the owner with /lsp on", true);
    }
    const validation = validateInput(params);
    if (validation !== undefined) return textResult(validation, true);
    const runId = owner.runId;
    try {
      onUpdate?.({
        content: [{ type: "text", text: `lsp ${params.action} in progress` }],
        details: buildPendingDetails(params.action as QueryAction),
      });
    } catch {
      // 部分结果回调失败不影响最终查询。
    }
    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    owner.abort.signal.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true || ctx.signal?.aborted === true || owner.abort.signal.aborted) abort.abort();
    const context: QueryContext = {
      ownerId: owner.id,
      worktreeRoot: owner.worktreeRoot,
      agentDir: this.agentDir(),
      config: owner.config,
      trusted: owner.trusted,
      signal: abort.signal,
    };
    const startedAt = performance.now();
    try {
      const result = await owner.query.execute(
        {
          action: params.action as QueryAction,
          ...(params.file === undefined ? {} : { file: params.file }),
          ...(params.line === undefined ? {} : { line: params.line }),
          ...(params.column === undefined ? {} : { column: params.column }),
          ...(params.query === undefined ? {} : { query: params.query }),
          ...(params.limit === undefined ? {} : { limit: params.limit }),
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        },
        context,
      );
      if (this.owner?.runId !== runId) return textResult("lsp owner changed; result discarded", true);
      const meta: string[] = [];
      if (result.status !== "ok") meta.push(`status: ${result.status}`);
      if (result.truncated === true) meta.push("truncated: true");
      if (result.nextCursor !== undefined) meta.push(`cursor: ${result.nextCursor} (use action=page)`);
      for (const warning of result.warnings ?? []) meta.push(`warning: ${warning}`);
      const modelText = `${meta.length === 0 ? "" : `${meta.join("\n")}\n`}${result.content}`;
      const bounded = boundText(modelText, HARD_OUTPUT_BYTES);
      const response = bounded.truncated ? { ...result, content: bounded.text, truncated: true } : result;
      const action = response.pageAction ?? (params.action as QueryAction);
      return {
        content: [{ type: "text", text: bounded.text }],
        details: buildDetails(
          response,
          action,
          Math.round(performance.now() - startedAt),
          this.owner.config.user.ui,
        ),
        isError: result.status === "error" || result.status === "denied" || result.status === "unsupported",
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      ctx.signal?.removeEventListener("abort", onAbort);
      owner.abort.signal.removeEventListener("abort", onAbort);
    }
  }

  private async onToolResult(event: ToolResultEvent, ctx: ExtensionContext): Promise<ToolResultEventResult | undefined> {
    const owner = this.owner;
    if (owner === undefined || !owner.enabled || !ctx.isProjectTrusted()) return undefined;
    const paths = extractChangedPaths({
      toolName: event.toolName,
      input: event.input,
      details: event.details,
      isError: event.isError,
    });
    if (paths.length === 0) return undefined;
    if (owner.config.user.warmOnEdit === true) this.warmInBackground(owner, paths);
    if (owner.config.user.diagnosticsAttachment === false) return undefined;
    const pending = owner.batcher.register(paths);
    if (pending === undefined) return undefined;
    const text = await pending;
    if (text === undefined || text.length === 0 || this.owner?.runId !== owner.runId) return undefined;
    return {
      content: [...event.content, { type: "text" as const, text }],
      ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
    };
  }

  private async inspect(paths: readonly string[], batchSignal?: AbortSignal): Promise<string | undefined> {
    const owner = this.owner;
    if (owner === undefined || !owner.enabled || isAborted(batchSignal)) return undefined;
    const statuses = owner.manager.status().filter((status) => status.state === "READY");
    if (statuses.length === 0) return undefined;
    const signal = batchSignal === undefined ? owner.abort.signal : AbortSignal.any([owner.abort.signal, batchSignal]);
    const parts: string[] = [];
    for (const rawPath of paths) {
      if (isAborted(batchSignal)) return undefined;
      const canonical = await canonicalize(rawPath.startsWith("/") ? rawPath : join(owner.worktreeRoot, rawPath));
      if (isAborted(batchSignal)) return undefined;
      if (canonical === undefined || !isInside(canonical, owner.worktreeRoot)) continue;
      const language = detectLanguage(canonical);
      if (language === undefined) continue;
      const running = statuses.some((status) => status.language === language && isInside(canonical, status.root));
      if (!running) continue;
      const file = displayPath(owner.worktreeRoot, canonical);
      const result = await owner.query.execute(
        { action: "diagnostics", file, limit: 10 },
        {
          ownerId: owner.id,
          worktreeRoot: owner.worktreeRoot,
          agentDir: this.agentDir(),
          config: owner.config,
          trusted: owner.trusted,
          signal,
        },
      );
      if (isAborted(batchSignal)) return undefined;
      if (result.freshness === "fresh" && (result.status === "ok" || result.status === "partial")) {
        parts.push(this.describeDelta(file, result));
      }
    }
    if (parts.length === 0) return undefined;
    const bounded = boundText(`LSP diagnostics (fresh):\n${parts.join("\n")}`, MAX_DIAGNOSTIC_TEXT_BYTES);
    return bounded.text;
  }

  private warmInBackground(owner: OwnerState, paths: readonly string[]): void {
    for (const rawPath of paths.slice(0, 10)) {
      void (async () => {
        const canonical = await canonicalize(rawPath.startsWith("/") ? rawPath : join(owner.worktreeRoot, rawPath));
        if (canonical === undefined || !isInside(canonical, owner.worktreeRoot)) return;
        if (detectLanguage(canonical) === undefined) return;
        if (this.owner?.runId !== owner.runId) return;
        await owner.query.execute(
          { action: "diagnostics", file: displayPath(owner.worktreeRoot, canonical), limit: 10 },
          {
            ownerId: owner.id,
            worktreeRoot: owner.worktreeRoot,
            agentDir: this.agentDir(),
            config: owner.config,
            trusted: owner.trusted,
            signal: owner.abort.signal,
          },
        );
      })().catch(() => undefined);
    }
  }

  private describeDelta(file: string, result: QueryResponse): string {
    const owner = this.owner;
    if (owner === undefined) return `${file}: ${result.content}`;
    const key = `${owner.runId}:${result.generation ?? 0}:${file}`;
    const current = countsFrom(result.items ?? []);
    const truncated = result.truncated === true || (result.warnings ?? []).some((warning) => warning.includes("truncated"));
    if (truncated) return `${file}: current ${current.size} diagnostic entries (truncated)`;
    const baseline = this.baselines.get(key);
    this.baselines.set(key, current);
    return describeDelta(file, baseline, current);
  }

  private planModeDetected(): boolean {
    return this.pi
      .getCommands()
      .some(
        (command) =>
          command.name === "plan" &&
          (command.sourceInfo.source.includes("plan-mode") || command.sourceInfo.path.includes("/plan-mode/")),
      );
  }

  private createManager(ownerId: string, worktreeRoot: string, config?: EffectiveConfig): ServerManager {
    const factory = this.options.createManager;
    const managerOptions: ConstructorParameters<typeof ServerManager>[0] = {
      ownerId,
      agentDir: this.agentDir(),
      maxActive: Math.min(5, Math.max(1, config?.user.maxServers ?? 2)),
    };
    if (factory !== undefined) return factory(managerOptions);
    void worktreeRoot;
    return new ServerManager(managerOptions);
  }

  private async loadConfig(
    worktreeRoot: string,
    user?: LoadedConfig<UserConfig>,
  ): Promise<{ config: EffectiveConfig; diagnostics: ConfigDiagnostic[] }> {
    if (this.options.loadConfig !== undefined) return this.options.loadConfig(this.agentDir(), worktreeRoot);
    const loadedUser = user ?? (await loadUserConfig(this.agentDir()));
    const project = await loadProjectConfig(worktreeRoot);
    return {
      config: mergeConfig(loadedUser.config, project.config, worktreeRoot),
      diagnostics: [...loadedUser.diagnostics, ...project.diagnostics],
    };
  }

  private agentDir(): string {
    return this.options.agentDir ?? getAgentDir();
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.transition.then(task, task);
    this.transition = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function validateInput(input: LspToolInput): string | undefined {
  if (!ACTIONS.has(input.action)) return `unknown action: ${input.action}`;
  if (input.action === "page") {
    return input.cursor === undefined ? "cursor is required for page" : undefined;
  }
  if (input.action === "status") return undefined;
  if (input.file === undefined) return `file is required for ${input.action}`;
  if (input.action === "definition" || input.action === "type_definition" || input.action === "implementation" || input.action === "references" || input.action === "hover") {
    if (input.line === undefined || input.column === undefined) return "line and column are required";
  }
  if (input.action === "workspace_symbols" && (input.query === undefined || input.query.length === 0)) {
    return "query is required for workspace_symbols";
  }
  return undefined;
}

function textResult(text: string, isError: boolean): { content: Array<{ type: "text"; text: string }>; details: unknown; isError: boolean } {
  return { content: [{ type: "text", text: boundText(text, HARD_OUTPUT_BYTES).text }], details: undefined, isError };
}

function aliveProcessGroup(pid: number): boolean {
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
