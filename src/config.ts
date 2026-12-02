import { readFile, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { isRecord } from "./core/guards.js";

export type LanguageId = "go" | "python" | "rust" | "typescript" | "java";

export const LANGUAGE_IDS: readonly LanguageId[] = ["go", "python", "rust", "typescript", "java"];

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface ServerCommandConfig {
  command?: string[];
  env?: Record<string, string>;
  initializationOptions?: JsonValue;
  javaHome?: string;
}

export interface LanguageToggle {
  disabled?: boolean;
}

export interface ProjectAuthorization {
  servers?: Partial<Record<LanguageId, ServerCommandConfig>>;
}

export interface UserConfig {
  enabled?: boolean;
  version?: number;
  masonBin?: string;
  systemPathDirs?: string[];
  maxServers?: number;
  warmOnEdit?: boolean;
  ui?: "auto" | "text";
  diagnosticsAttachment?: boolean;
  servers?: Partial<Record<LanguageId, ServerCommandConfig>>;
  languages?: Partial<Record<LanguageId, LanguageToggle>>;
  projects?: Record<string, ProjectAuthorization>;
}

export interface ProjectConfig {
  enabled?: boolean;
  roots?: Partial<Record<LanguageId, string>>;
  languages?: Partial<Record<LanguageId, LanguageToggle>>;
}

export interface ConfigDiagnostic {
  source: "user" | "project";
  path: string;
  message: string;
}

export interface LoadedConfig<T> {
  config: T;
  diagnostics: ConfigDiagnostic[];
  path: string | undefined;
}

type KeyTable = Readonly<Record<string, true>>;

const USER_KEYS: KeyTable = {
  enabled: true,
  version: true,
  masonBin: true,
  systemPathDirs: true,
  maxServers: true,
  warmOnEdit: true,
  ui: true,
  diagnosticsAttachment: true,
  servers: true,
  languages: true,
  projects: true,
};
const SERVER_KEYS: KeyTable = { command: true, env: true, initializationOptions: true, javaHome: true };
const PROJECT_KEYS: KeyTable = { enabled: true, roots: true, languages: true };

export function parseUserConfig(value: unknown, path: string): LoadedConfig<UserConfig> {
  const diagnostics: ConfigDiagnostic[] = [];
  const config: UserConfig = {};
  if (!isRecord(value)) {
    diagnostics.push({ source: "user", path, message: "config must be a JSON object" });
    return { config, diagnostics, path };
  }
  rejectUnknown(value, USER_KEYS, "user", path, diagnostics);
  copyBoolean(value, "enabled", config, diagnostics, path, "user");
  copyNumber(value, "version", config, diagnostics, path, "user");
  copyString(value, "masonBin", config, diagnostics, path, "user");
  copyStringArray(value, "systemPathDirs", config, diagnostics, path, "user");
  copyNumber(value, "maxServers", config, diagnostics, path, "user");
  copyBoolean(value, "warmOnEdit", config, diagnostics, path, "user");
  copyBoolean(value, "diagnosticsAttachment", config, diagnostics, path, "user");
  if (value.ui !== undefined) {
    if (value.ui === "auto" || value.ui === "text") config.ui = value.ui;
    else diagnostics.push({ source: "user", path, message: "ui must be \"auto\" or \"text\"" });
  }
  if (config.maxServers !== undefined && (!Number.isInteger(config.maxServers) || config.maxServers < 1 || config.maxServers > 5)) {
    diagnostics.push({ source: "user", path, message: "maxServers must be an integer from 1 to 5" });
    delete config.maxServers;
  }
  if (value.servers !== undefined) config.servers = parseServers(value.servers, "user", path, diagnostics);
  if (value.languages !== undefined) config.languages = parseLanguages(value.languages, "user", path, diagnostics);
  if (value.projects !== undefined) config.projects = parseProjects(value.projects, path, diagnostics);
  return { config, diagnostics, path };
}

export function parseProjectConfig(value: unknown, path: string): LoadedConfig<ProjectConfig> {
  const diagnostics: ConfigDiagnostic[] = [];
  const config: ProjectConfig = {};
  if (!isRecord(value)) {
    diagnostics.push({ source: "project", path, message: "config must be a JSON object" });
    return { config, diagnostics, path };
  }
  rejectUnknown(value, PROJECT_KEYS, "project", path, diagnostics);
  copyBoolean(value, "enabled", config, diagnostics, path, "project");
  if (value.roots !== undefined) {
    if (!isRecord(value.roots)) {
      diagnostics.push({ source: "project", path, message: "roots must be an object" });
    } else {
      const roots: Partial<Record<LanguageId, string>> = {};
      for (const [key, root] of Object.entries(value.roots)) {
        if (!isLanguageId(key)) continue;
        if (typeof root !== "string") {
          diagnostics.push({ source: "project", path, message: `roots.${key} must be a string` });
          continue;
        }
        roots[key] = root;
      }
      config.roots = roots;
    }
  }
  if (value.languages !== undefined) config.languages = parseLanguages(value.languages, "project", path, diagnostics);
  return { config, diagnostics, path };
}

export interface EffectiveConfig {
  user: UserConfig;
  project: ProjectConfig;
  /** 项目 enabled=false 是否否决本 worktree 的启用 */
  projectDisabled: boolean;
  server: Partial<Record<LanguageId, ServerCommandConfig>>;
  disabledLanguages: Set<LanguageId>;
  roots: Partial<Record<LanguageId, string>>;
}

export function mergeConfig(user: UserConfig, project: ProjectConfig, canonicalWorktree: string): EffectiveConfig {
  const authorized = user.projects?.[canonicalWorktree]?.servers ?? {};
  const server: Partial<Record<LanguageId, ServerCommandConfig>> = {};
  for (const language of LANGUAGE_IDS) {
    const base = user.servers?.[language];
    const projectServer = authorized[language];
    if (base === undefined && projectServer === undefined) continue;
    server[language] = { ...base, ...projectServer };
  }
  const disabledLanguages = new Set<LanguageId>();
  for (const language of LANGUAGE_IDS) {
    if (user.languages?.[language]?.disabled === true) disabledLanguages.add(language);
    if (project.languages?.[language]?.disabled === true) disabledLanguages.add(language);
  }
  return {
    user,
    project,
    projectDisabled: project.enabled === false,
    server,
    disabledLanguages,
    roots: project.roots ?? {},
  };
}

function parseServers(
  value: unknown,
  source: "user" | "project",
  path: string,
  diagnostics: ConfigDiagnostic[],
): Partial<Record<LanguageId, ServerCommandConfig>> {
  const result: Partial<Record<LanguageId, ServerCommandConfig>> = {};
  if (!isRecord(value)) {
    diagnostics.push({ source, path, message: "servers must be an object" });
    return result;
  }
  for (const [key, raw] of Object.entries(value)) {
    if (!isLanguageId(key)) continue;
    const parsed = parseServer(raw, source, path, diagnostics, key);
    if (parsed !== undefined) result[key] = parsed;
  }
  return result;
}

function parseServer(
  value: unknown,
  source: "user" | "project",
  path: string,
  diagnostics: ConfigDiagnostic[],
  language: string,
): ServerCommandConfig | undefined {
  if (!isRecord(value)) {
    diagnostics.push({ source, path, message: `servers.${language} must be an object` });
    return undefined;
  }
  rejectUnknown(value, SERVER_KEYS, source, path, diagnostics, `servers.${language}`);
  const parsed: ServerCommandConfig = {};
  if (value.command !== undefined) {
    if (!Array.isArray(value.command) || value.command.length === 0 || !value.command.every((item) => typeof item === "string")) {
      diagnostics.push({ source, path, message: `servers.${language}.command must be a non-empty string array` });
    } else {
      parsed.command = [...value.command];
    }
  }
  if (value.env !== undefined) {
    if (!isRecord(value.env) || !Object.values(value.env).every((item) => typeof item === "string")) {
      diagnostics.push({ source, path, message: `servers.${language}.env must be a string map` });
    } else {
      parsed.env = { ...(value.env as Record<string, string>) };
    }
  }
  if (value.initializationOptions !== undefined) parsed.initializationOptions = value.initializationOptions as JsonValue;
  if (value.javaHome !== undefined) {
    if (typeof value.javaHome !== "string") {
      diagnostics.push({ source, path, message: `servers.${language}.javaHome must be a string` });
    } else {
      parsed.javaHome = value.javaHome;
    }
  }
  return parsed;
}

function parseLanguages(
  value: unknown,
  source: "user" | "project",
  path: string,
  diagnostics: ConfigDiagnostic[],
): Partial<Record<LanguageId, LanguageToggle>> {
  const result: Partial<Record<LanguageId, LanguageToggle>> = {};
  if (!isRecord(value)) {
    diagnostics.push({ source, path, message: "languages must be an object" });
    return result;
  }
  for (const [key, raw] of Object.entries(value)) {
    if (!isLanguageId(key)) continue;
    if (!isRecord(raw)) {
      diagnostics.push({ source, path, message: `languages.${key} must be an object` });
      continue;
    }
    const toggle: LanguageToggle = {};
    if (raw.disabled !== undefined) {
      if (typeof raw.disabled === "boolean") toggle.disabled = raw.disabled;
      else diagnostics.push({ source, path, message: `languages.${key}.disabled must be a boolean` });
    }
    const allowed: KeyTable = { disabled: true };
    rejectUnknown(raw, allowed, source, path, diagnostics, `languages.${key}`);
    result[key] = toggle;
  }
  return result;
}

function parseProjects(
  value: unknown,
  path: string,
  diagnostics: ConfigDiagnostic[],
): Record<string, ProjectAuthorization> {
  const result: Record<string, ProjectAuthorization> = {};
  if (!isRecord(value)) {
    diagnostics.push({ source: "user", path, message: "projects must be an object" });
    return result;
  }
  for (const [canonicalPath, raw] of Object.entries(value)) {
    if (!canonicalPath.startsWith("/")) {
      diagnostics.push({ source: "user", path, message: `projects key must be an absolute canonical path: ${canonicalPath}` });
      continue;
    }
    if (!isRecord(raw)) {
      diagnostics.push({ source: "user", path, message: `projects.${canonicalPath} must be an object` });
      continue;
    }
    const allowed: KeyTable = { servers: true };
    rejectUnknown(raw, allowed, "user", path, diagnostics, `projects.${canonicalPath}`);
    if (raw.servers !== undefined) {
      result[canonicalPath] = { servers: parseServers(raw.servers, "user", path, diagnostics) };
    } else {
      result[canonicalPath] = {};
    }
  }
  return result;
}

function rejectUnknown(
  value: Record<string, unknown>,
  allowed: KeyTable,
  source: "user" | "project",
  path: string,
  diagnostics: ConfigDiagnostic[],
  prefix?: string,
): void {
  for (const key of Object.keys(value)) {
    if (allowed[key] !== true) {
      const name = prefix === undefined ? key : `${prefix}.${key}`;
      diagnostics.push({ source, path, message: `unknown key: ${name}` });
    }
  }
}

function copyString<K extends string>(
  value: Record<string, unknown>,
  key: K,
  target: Partial<Record<K, string>>,
  diagnostics: ConfigDiagnostic[],
  path: string,
  source: "user" | "project",
): void {
  const raw = value[key];
  if (raw === undefined) return;
  if (typeof raw === "string") target[key] = raw;
  else diagnostics.push({ source, path, message: `${key} must be a string` });
}

function copyStringArray<K extends string>(
  value: Record<string, unknown>,
  key: K,
  target: Partial<Record<K, string[]>>,
  diagnostics: ConfigDiagnostic[],
  path: string,
  source: "user" | "project",
): void {
  const raw = value[key];
  if (raw === undefined) return;
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) target[key] = [...raw];
  else diagnostics.push({ source, path, message: `${key} must be a string array` });
}

function copyNumber<K extends string>(
  value: Record<string, unknown>,
  key: K,
  target: Partial<Record<K, number>>,
  diagnostics: ConfigDiagnostic[],
  path: string,
  source: "user" | "project",
): void {
  const raw = value[key];
  if (raw === undefined) return;
  if (typeof raw === "number" && Number.isFinite(raw)) target[key] = raw;
  else diagnostics.push({ source, path, message: `${key} must be a number` });
}

function copyBoolean<K extends string>(
  value: Record<string, unknown>,
  key: K,
  target: Partial<Record<K, boolean>>,
  diagnostics: ConfigDiagnostic[],
  path: string,
  source: "user" | "project",
): void {
  const raw = value[key];
  if (raw === undefined) return;
  if (typeof raw === "boolean") target[key] = raw;
  else diagnostics.push({ source, path, message: `${key} must be a boolean` });
}

export function isLanguageId(value: string): value is LanguageId {
  return (LANGUAGE_IDS as readonly string[]).includes(value);
}

export async function loadUserConfig(agentDir: string): Promise<LoadedConfig<UserConfig>> {
  const path = join(agentDir, "lsp.json");
  const raw = await readJson(path, "user");
  if (raw.kind === "missing") return { config: {}, diagnostics: [], path: undefined };
  if (raw.kind === "error") return { config: {}, diagnostics: [raw.diagnostic], path };
  return parseUserConfig(raw.value, path);
}

export async function loadProjectConfig(canonicalWorktree: string): Promise<LoadedConfig<ProjectConfig>> {
  const path = join(canonicalWorktree, ".pi", "lsp.json");
  const raw = await readJson(path, "project");
  if (raw.kind === "missing") return { config: {}, diagnostics: [], path: undefined };
  if (raw.kind === "error") return { config: {}, diagnostics: [raw.diagnostic], path };
  const canonicalRoot = await realpath(canonicalWorktree);
  const canonicalFile = await realpath(path).catch(() => undefined);
  if (canonicalFile === undefined || !canonicalFile.startsWith(canonicalRoot + sep)) {
    return {
      config: {},
      diagnostics: [
        {
          source: "project",
          path,
          message: "project config resolves outside the canonical worktree; ignored",
        },
      ],
      path,
    };
  }
  return parseProjectConfig(raw.value, path);
}

type ReadJsonResult =
  | { kind: "ok"; value: unknown }
  | { kind: "missing" }
  | { kind: "error"; diagnostic: ConfigDiagnostic };

async function readJson(path: string, source: "user" | "project"): Promise<ReadJsonResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    return {
      kind: "error",
      diagnostic: { source, path, message: `cannot read config: ${messageOf(error)}` },
    };
  }
  try {
    return { kind: "ok", value: JSON.parse(text) };
  } catch (error) {
    return {
      kind: "error",
      diagnostic: { source, path, message: `invalid JSON: ${messageOf(error)}` },
    };
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
