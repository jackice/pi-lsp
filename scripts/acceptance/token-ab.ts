#!/usr/bin/env node
/** LT16 observational A/B: native tools vs native+lsp, 5 tasks × 3 paired runs. */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const extension = join(repo, "dist/index.js");
const outputDir = join(repo, "docs/acceptance/G3");
await mkdir(outputDir, { recursive: true });
const created = await mkdtemp(join(tmpdir(), "pi-lsp-ab-"));
const root = await realpath(created);
const agentDir = "/tmp/pi-lsp-probe-agent";

const files: Record<string, string> = {
  "go.mod": "module example.com/ab\n\ngo 1.23\n",
  "main.go": [
    "package main",
    "",
    'import "fmt"',
    "",
    "type Greeter struct{ Name string }",
    "",
    'func (g Greeter) Greet() string { return fmt.Sprintf("hi %s", g.Name) }',
    "",
    "func main() {",
    '\tg := Greeter{Name: "g0"}',
    "\tfmt.Println(g.Greet())",
    "}",
    "",
  ].join("\n"),
  "main.py": [
    "class Greeter:",
    '    def greet(self) -> str:',
    '        return "hi"',
    "",
    "",
    "def main() -> None:",
    "    g = Greeter()",
    "    print(g.greet())",
    "",
  ].join("\n"),
  "lib.rs": [
    "pub struct Greeter { pub name: String }",
    "",
    "impl Greeter {",
    '    pub fn greet(&self) -> String { format!("hi {}", self.name) }',
    "}",
    "",
  ].join("\n"),
  "main.ts": [
    "class Greeter {",
    "  constructor(public name: string) {}",
    "  greet(): string { return `hi ${this.name}`; }",
    "}",
    "",
  ].join("\n"),
  "Main.java": [
    "public class Main {",
    "  static class Greeter {",
    '    String greet() { return "hi"; }',
    "  }",
    "}",
    "",
  ].join("\n"),
  "pyproject.toml": "[project]\nname = \"ab\"\nversion = \"0.0.0\"\n",
  "tsconfig.json": '{"compilerOptions":{"strict":true,"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext"},"include":["*.ts"]}\n',
  "Cargo.toml": "[package]\nname = \"ab\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
};
for (const [path, content] of Object.entries(files)) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

const tasks = [
  { id: "go", file: "main.go", symbol: "method Greet", expected: "7" },
  { id: "python", file: "main.py", symbol: "def greet", expected: "2" },
  { id: "rust", file: "lib.rs", symbol: "pub fn greet", expected: "4" },
  { id: "typescript", file: "main.ts", symbol: "greet(): string", expected: "3" },
  { id: "java", file: "Main.java", symbol: "String greet()", expected: "5" },
];

interface RunResult {
  ok: boolean;
  output: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: string[];
  wallMs: number;
  exitCode: number;
}

async function runArm(task: (typeof tasks)[number], arm: "A" | "B"): Promise<RunResult> {
  const prompt = `In ${task.file}, which 1-based line contains ${task.symbol}? Use any available tools. Answer with a single number.`;
  const args = [
    "--agent-dir",
    agentDir,
    "--no-extensions",
    ...(arm === "B" ? ["-e", extension, "--lsp"] : []),
    "--no-session",
    "-nc",
    "-p",
    prompt,
    "--mode",
    "json",
  ];
  const started = Date.now();
  const { stdout, exitCode } = await spawnPi(args);
  const parsed = parse(stdout);
  return { ...parsed, wallMs: Date.now() - started, exitCode };
}

function spawnPi(args: string[]): Promise<{ stdout: string; exitCode: number }> {
  const child = spawn("pi", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.resume();
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  return new Promise((resolve) => {
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(stdout).toString("utf8"), exitCode: code ?? 1 });
    });
  });
}

function parse(stdout: string): Omit<RunResult, "wallMs" | "exitCode"> {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let output = "";
  const toolCalls: string[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event !== "object" || event === null) continue;
    const type = Reflect.get(event, "type");
    if (type === "message_end") {
      const message = Reflect.get(event, "message");
      if (typeof message === "object" && message !== null && Reflect.get(message, "role") === "assistant") {
        const usage = Reflect.get(message, "usage");
        if (typeof usage === "object" && usage !== null) {
          inputTokens += Number(Reflect.get(usage, "input") ?? 0);
          outputTokens += Number(Reflect.get(usage, "output") ?? 0);
          totalTokens += Number(Reflect.get(usage, "totalTokens") ?? 0);
        }
        const content = Reflect.get(message, "content");
        if (typeof content === "string") output = content;
        else if (Array.isArray(content)) {
          output = content
            .map((part) =>
              typeof part === "object" && part !== null && Reflect.get(part, "type") === "text"
                ? String(Reflect.get(part, "text") ?? "")
                : "",
            )
            .join("");
        }
      }
    }
    if (type === "tool_execution_start") {
      const name = Reflect.get(event, "toolName");
      if (typeof name === "string") toolCalls.push(name);
    }
  }
  return { ok: false, output, inputTokens, outputTokens, totalTokens, toolCalls };
}

const report: Array<Record<string, unknown>> = [];
for (let round = 0; round < 3; round += 1) {
  for (const task of tasks) {
    const order: Array<"A" | "B"> = round % 2 === 0 ? ["A", "B"] : ["B", "A"];
    for (const arm of order) {
      const result = await runArm(task, arm);
    const correct = new RegExp(`\\b${task.expected}\\b`).test(result.output);
    report.push({
      round,
      task: task.id,
      arm,
      correct,
      exitCode: result.exitCode,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      totalTokens: result.totalTokens,
      toolCalls: result.toolCalls,
      wallMs: result.wallMs,
      answer: result.output.slice(0, 200),
    });
    console.log(JSON.stringify({ round, task: task.id, arm, correct, tokens: result.totalTokens, tools: result.toolCalls }));
    }
  }
}

function aggregate(arm: "A" | "B"): Record<string, unknown> {
  const rows = report.filter((row) => row.arm === arm);
  const totals = rows.map((row) => Number(row.totalTokens));
  const sorted = [...totals].sort((a, b) => a - b);
  return {
    runs: rows.length,
    correct: rows.filter((row) => row.correct === true).length,
    medianTokens: sorted[Math.floor(sorted.length / 2)] ?? 0,
    totalTokens: totals.reduce((sum, value) => sum + value, 0),
    medianWallMs: [...rows.map((row) => Number(row.wallMs))].sort((a, b) => a - b)[Math.floor(rows.length / 2)] ?? 0,
    toolCalls: rows.reduce((sum, row) => sum + (Array.isArray(row.toolCalls) ? row.toolCalls.length : 0), 0),
  };
}

await writeFile(
  join(outputDir, "token-ab.json"),
  `${JSON.stringify({ capturedAt: new Date().toISOString(), model: "gpt-6-luna", rounds: 3, tasks: tasks.length, A: aggregate("A"), B: aggregate("B"), rows: report }, null, 2)}\n`,
);
console.log(JSON.stringify({ A: aggregate("A"), B: aggregate("B") }));
await rm(created, { recursive: true, force: true });
