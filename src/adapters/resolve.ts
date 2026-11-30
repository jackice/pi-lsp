import type { LanguageId } from "../config.js";
import { adapterFor } from "../adapters/registry.js";
import type { EffectiveConfig } from "../config.js";
import { canonicalize, isInside } from "../core/paths.js";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { homedir } from "node:os";

export type ExecutableSource = "explicit" | "system-path" | "mason";

export interface ResolvedServer {
  language: LanguageId;
  /** 已验证的 canonical 目标，用于信任判断。 */
  path: string;
  /** 实际执行入口；保留 rustup 等 shim 的代理名。 */
  execPath: string;
  args: string[];
  source: ExecutableSource;
  env: Record<string, string>;
}

export type ResolveFailureCode = "E_NOT_FOUND" | "E_DENIED" | "E_TRUST" | "E_CONFIG";

export interface ResolveFailure {
  ok: false;
  code: ResolveFailureCode;
  message: string;
}

export type ResolveResult = { ok: true; value: ResolvedServer } | ResolveFailure;

export interface ResolveRequest {
  language: LanguageId;
  worktreeRoot: string;
  config: EffectiveConfig;
  trusted: boolean;
  agentDir: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

interface CacheEntry {
  key: string;
  expires: number;
  result: ResolveResult;
}

const CACHE = new Map<LanguageId, CacheEntry>();
const CACHE_TTL_MS = 60_000;

export function clearResolutionCache(): void {
  CACHE.clear();
}

export async function resolveServer(request: ResolveRequest): Promise<ResolveResult> {
  const key = fingerprint(request);
  const now = request.now ?? Date.now();
  const cached = CACHE.get(request.language);
  if (cached !== undefined && cached.expires > now && cached.key === key) return cached.result;
  const result = await resolveUncached(request);
  CACHE.set(request.language, { key, expires: now + CACHE_TTL_MS, result });
  return result;
}

async function resolveUncached(request: ResolveRequest): Promise<ResolveResult> {
  const adapter = adapterFor(request.language);
  const worktreeRoot = (await canonicalize(request.worktreeRoot)) ?? request.worktreeRoot;
  const configured = request.config.server[request.language];
  const env = request.env ?? process.env;
  const explicit = configured?.command;
  const commands = explicit === undefined
    ? [adapter.defaultCommand, ...(adapter.alternativeCommands ?? [])]
    : [explicit];

  for (const command of commands) {
    if (command.length === 0) continue;
    const executable = command[0];
    if (executable === undefined) continue;
    const args = command.slice(1);
    if (executable.includes("/") && !executable.startsWith("/")) {
      return { ok: false, code: "E_CONFIG", message: `command must be an absolute path or a bare name: ${executable}` };
    }
    const candidates = executable.startsWith("/")
      ? [{ directory: undefined, path: executable }]
      : executableDirectories(request, env).map((directory) => ({ directory, path: join(directory, executable) }));

    for (const candidate of candidates) {
      const resolved = await tryCandidate(candidate.path, candidate.directory, explicit !== undefined, request, worktreeRoot);
      if (resolved === "denied") {
        return { ok: false, code: "E_DENIED", message: `program inside the worktree is not authorized: ${candidate.path}` };
      }
      if (resolved === "trust") {
        return { ok: false, code: "E_TRUST", message: "project-local program requires a trusted worktree" };
      }
      if (resolved !== undefined) {
        return {
          ok: true,
          value: {
            language: request.language,
            path: resolved.path,
            execPath: resolved.execPath,
            args,
            source: resolved.source,
            env: { ...configured?.env },
          },
        };
      }
    }
  }

  const hint = `install ${adapter.defaultCommand[0]} or configure servers.${request.language}.command`;
  return { ok: false, code: "E_NOT_FOUND", message: `${request.language} language server not found; ${hint}` };
}

function executableDirectories(request: ResolveRequest, env: NodeJS.ProcessEnv): string[] {
  const configured = request.config.user.systemPathDirs ?? [];
  const pathDirs = (env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry.startsWith("/"));
  const mason = request.config.user.masonBin ?? join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "nvim", "mason", "bin");
  return [...new Set([...configured, ...pathDirs, mason])];
}

async function tryCandidate(
  path: string,
  directory: string | undefined,
  explicit: boolean,
  request: ResolveRequest,
  worktreeRoot: string,
): Promise<{ path: string; execPath: string; source: ExecutableSource } | "denied" | "trust" | undefined> {
  const canonical = await canonicalize(path);
  if (canonical === undefined) return undefined;
  const info = await stat(canonical).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  const accessible = await access(canonical, constants.X_OK).then(() => true, () => false);
  if (!accessible) return undefined;

  const insideWorktree = isInside(canonical, worktreeRoot);
  if (insideWorktree) {
    const projectAuthorized =
      request.config.user.projects?.[worktreeRoot]?.servers?.[request.language]?.command !== undefined;
    if (!projectAuthorized) return "denied";
    if (!request.trusted) return "trust";
  }

  const fromMason = directory !== undefined && directory.endsWith("/nvim/mason/bin");
  const source: ExecutableSource = explicit ? "explicit" : fromMason ? "mason" : "system-path";
  return { path: canonical, execPath: path, source };
}

function fingerprint(request: ResolveRequest): string {
  const configured = request.config.server[request.language];
  return JSON.stringify({
    worktree: request.worktreeRoot,
    trusted: request.trusted,
    command: configured?.command,
    env: configured?.env,
    masonBin: request.config.user.masonBin,
    systemPathDirs: request.config.user.systemPathDirs,
    agentDir: request.agentDir,
  });
}
