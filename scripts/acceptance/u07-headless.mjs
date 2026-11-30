#!/usr/bin/env node
/** U07 headless: pi-ui must not be required when no TUI view renders. */
import { spawn } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const repo = process.cwd();
const probe = join(repo, "scripts/acceptance/ui-load-probe.cjs");
const agent = "/tmp/pi-lsp-u07-on";
const logs = ["/tmp/pi-lsp-headless-ui.log", "/tmp/pi-lsp-control-ui.log"];

async function run(command, args, log, env = {}, cwd = "/tmp/pi-lsp-project") {
  await unlink(log).catch(() => undefined);
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, PI_UI_LOAD_LOG: log, NODE_OPTIONS: `--require ${probe}`, ...env },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  const loads = JSON.parse(await readFile(log, "utf8").catch(() => "[]"));
  return { code, loads, stderr: stderr.slice(-300) };
}

const headless = await run("pi", [
  "--agent-dir", agent, "--lsp", "--tools", "lsp", "--no-session", "-nc",
  "-p", "Use the lsp tool with action=status once, then reply DONE.", "--mode", "json",
], logs[0]);
const control = await run(process.execPath, ["-e", "require('@jackice/pi-ui/views/lsp')"], logs[1], {}, repo);
const report = {
  capturedAt: new Date().toISOString(),
  note: "CJS require probe; headless Pi must not require @jackice/pi-ui, control must.",
  headless: { exitCode: headless.code, uiLoads: headless.loads.length, loads: headless.loads },
  control: { exitCode: control.code, uiLoads: control.loads.length, loads: control.loads },
};
await mkdir(join(repo, "docs/acceptance/U"), { recursive: true });
await writeFile(join(repo, "docs/acceptance/U/u07-headless.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
