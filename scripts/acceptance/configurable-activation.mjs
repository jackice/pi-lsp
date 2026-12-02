#!/usr/bin/env node
/**
 * 可配置启用 G2 验收：真实 Pi + 本地 faux provider。
 * 用法：node scripts/acceptance/configurable-activation.mjs
 * 证据目录：PI_ACTIVATION_EVIDENCE_DIR（缺省创建独立临时目录并打印）。
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const provider = join(repo, "test/pi/fake-provider.mjs");
const extension = join(repo, "dist/index.js");
const fakeServer = join(repo, "test/fixtures/fake-lsp-server.mjs");
const evidence = process.env.PI_ACTIVATION_EVIDENCE_DIR ?? (await mkdtemp(join(tmpdir(), "pi-lsp-activation-")));
await mkdir(evidence, { recursive: true });
if (process.env.PI_ACTIVATION_EVIDENCE_DIR === undefined) console.log(`evidence: ${evidence}`);

const source = "const value = 1;\n";
const cases = [
  { name: "enabled-true", config: { enabled: true }, expectTool: true },
  { name: "enabled-false", config: { enabled: false }, expectTool: false },
  { name: "missing", config: undefined, expectTool: false },
  { name: "project-veto", config: { enabled: true }, project: { enabled: false }, expectTool: false },
  { name: "explicit-flag", config: { enabled: false }, flag: true, expectTool: true },
  {
    name: "definition",
    config: { enabled: true, servers: { typescript: {} } },
    action: "definition",
    expectTool: true,
    expectText: "src/main.ts:1:7",
  },
];

function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stdout.on("data", () => undefined);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

const summary = { capturedAt: new Date().toISOString(), platform: process.platform, arch: process.arch, pi: process.env.PI_CLI ?? "pi", cases: [] };
let failed = 0;

for (const testCase of cases) {
  const runDir = await mkdtemp(join(tmpdir(), `pi-lsp-${testCase.name}-`));
  const root = await realpath(runDir);
  const agent = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(agent, { recursive: true });
  await writeFile(join(workspace, "src/main.ts"), source);
  await writeFile(join(workspace, "tsconfig.json"), "{}");
  if (testCase.project !== undefined) {
    await mkdir(join(workspace, ".pi"), { recursive: true });
    await writeFile(join(workspace, ".pi/lsp.json"), JSON.stringify(testCase.project));
  }
  const config = structuredClone(testCase.config ?? {});
  if (testCase.action === "definition") {
    const uri = `file://${join(workspace, "src/main.ts")}`;
    config.servers = {
      typescript: {
        command: [process.execPath, fakeServer],
        env: {
          FAKE_DEFINITION: JSON.stringify([
            { uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } } },
          ]),
        },
      },
    };
  }
  if (testCase.config !== undefined) await writeFile(join(agent, "lsp.json"), JSON.stringify(config));
  const capture = join(evidence, `provider/${testCase.name}.jsonl`);
  await mkdir(dirname(capture), { recursive: true });
  const args = [
    "--no-extensions",
    "-e",
    provider,
    "-e",
    extension,
    "--provider",
    "faux",
    "--model",
    "faux-1",
    "--approve",
    "--no-builtin-tools",
    "-p",
    "run lsp status",
  ];
  if (testCase.flag === true) args.splice(args.length - 2, 0, "--lsp");
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agent,
    PI_LSP_CAPTURE: capture,
    ...(testCase.action === undefined ? {} : { PI_LSP_ACTION: testCase.action }),
  };
  await rm(capture, { force: true });
  const result = await run(process.env.PI_CLI ?? "pi", args, { cwd: workspace, env });
  await writeFile(join(evidence, `provider/${testCase.name}.log`), result.stderr);
  const rows = (await readFile(capture, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const toolNames = rows[0]?.toolNames ?? [];
  const text = JSON.stringify(rows);
  const problems = [];
  if (result.code !== 0) problems.push(`pi exited ${result.code}`);
  if (rows[0]?.call !== 0) problems.push("capture was not a fresh run");
  if ((toolNames[0] === "lsp") !== testCase.expectTool) problems.push(`first tools ${JSON.stringify(toolNames)}`);
  if (testCase.expectText !== undefined && !text.includes(testCase.expectText)) problems.push(`missing text ${testCase.expectText}`);
  if (testCase.expectTool && testCase.action !== "definition" && !/lsp enabled|no language servers running/.test(text)) {
    problems.push("missing enabled status");
  }
  if (problems.length > 0) failed += 1;
  summary.cases.push({ name: testCase.name, exit: result.code, toolNames, problems });
  console.log(JSON.stringify({ case: testCase.name, exit: result.code, toolNames, ok: problems.length === 0 }));
}

await writeFile(join(evidence, "runner.json"), `${JSON.stringify(summary, null, 2)}\n`);
if (failed > 0) {
  console.error(`${failed} case(s) failed`);
  process.exit(1);
}
