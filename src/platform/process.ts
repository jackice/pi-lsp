import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export interface SpawnSpec {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
}

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export class ManagedProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  private exitPromise: Promise<ProcessExit>;
  private exited = false;

  constructor(child: ChildProcess, pid: number) {
    this.child = child;
    this.pid = pid;
    child.on("error", () => undefined);
    const exit = Promise.withResolvers<ProcessExit>();
    this.exitPromise = exit.promise;
    child.once("exit", (code, signal) => {
      this.exited = true;
      exit.resolve({ code, signal });
    });
  }

  get hasExited(): boolean {
    return this.exited;
  }

  isGroupAlive(): boolean {
    try {
      process.kill(-this.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  signalGroup(signal: NodeJS.Signals): boolean {
    try {
      process.kill(-this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  waitExit(timeoutMs: number): Promise<ProcessExit | undefined> {
    if (this.exited) return this.exitPromise;
    return Promise.race([this.exitPromise, delay(timeoutMs).then(() => undefined)]);
  }
}

export function spawnManaged(spec: SpawnSpec): ManagedProcess {
  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  if (child.pid === undefined) {
    // 保留一个 error 监听，避免异步 'error' 未被观察导致宿主崩溃。
    child.on("error", () => undefined);
    throw new Error(`failed to spawn ${spec.command}`);
  }
  return new ManagedProcess(child, child.pid);
}

export interface TerminateOptions {
  termTimeoutMs?: number;
  killTimeoutMs?: number;
  groupPollMs?: number;
}

export interface TerminateResult {
  clean: boolean;
  forced: boolean;
}

/** 先 SIGTERM 整个进程组，再 SIGKILL；返回进程组是否已确认回收。 */
export async function terminateProcessGroup(
  processHandle: ManagedProcess,
  options: TerminateOptions = {},
): Promise<TerminateResult> {
  const termTimeoutMs = options.termTimeoutMs ?? 2_000;
  const killTimeoutMs = options.killTimeoutMs ?? 2_000;
  const pollMs = options.groupPollMs ?? 25;

  if (!processHandle.isGroupAlive()) return { clean: true, forced: false };
  processHandle.signalGroup("SIGTERM");
  if (await waitGroupGone(processHandle, termTimeoutMs, pollMs)) return { clean: true, forced: false };

  processHandle.signalGroup("SIGKILL");
  const clean = await waitGroupGone(processHandle, killTimeoutMs, pollMs);
  return { clean, forced: true };
}

async function waitGroupGone(processHandle: ManagedProcess, timeoutMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!processHandle.isGroupAlive()) return true;
    if (Date.now() >= deadline) return false;
    await delay(pollMs);
  }
}

export function whitelistedEnv(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const allowed = [
    "HOME",
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "SHELL",
    "JAVA_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "SYSTEMROOT",
  ];
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) env[key] = value;
  return { ...env, ...overrides };
}
