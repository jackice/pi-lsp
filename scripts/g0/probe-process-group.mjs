#!/usr/bin/env node
/**
 * G0 探针：验证 detached 进程组信号能否回收包装器与后代。
 * 场景 A：组长存活并持有两个 sleep 后代。
 * 场景 B：包装器立即退出，后代继续持有管道。
 */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return "ok";
  } catch (error) {
    return error.code ?? String(error);
  }
}

async function scenario(name, script) {
  const dir = mkdtempSync(join(tmpdir(), "pi-lsp-g0-"));
  const pidFile = join(dir, "pids");
  const child = spawn("/bin/sh", ["-c", script.replaceAll("$PIDFILE", pidFile)], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  const pid = child.pid;
  if (pid === undefined) throw new Error("no pid");
  await sleep(400);
  const pids = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
  const before = pids.map((p) => ({ pid: p, alive: alive(p) }));
  const term = signalGroup(pid, "SIGTERM");
  const kill = signalGroup(pid, "SIGKILL");
  await sleep(400);
  const after = pids.map((p) => ({ pid: p, alive: alive(p) }));
  console.log(JSON.stringify({ name, groupLeader: pid, before, term, kill, after }));
}

await scenario("leader-with-children", "echo $$ $! > $PIDFILE; sleep 30 & echo $! >> $PIDFILE; wait");
await scenario("wrapper-exits-descendant-holds-pipe", "sleep 30 & echo $! > $PIDFILE; exit 0");
