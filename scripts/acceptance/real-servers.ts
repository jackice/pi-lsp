#!/usr/bin/env node
/**
 * G2 真实语言服务器证据：每语言一次 definition/hover/symbols/diagnostics。
 * 结果写入 docs/acceptance/G2/real-servers.json。
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeConfig, parseUserConfig } from "../../src/config.js";
import { QueryService } from "../../src/core/query.js";
import { ServerManager } from "../../src/core/server-manager.js";

const mason = join(process.env.HOME ?? "", ".local/share/nvim/mason/bin");
const repo = fileURLToPath(new URL("../..", import.meta.url));
const outputDir = join(repo, "docs/acceptance/G2");
await mkdir(outputDir, { recursive: true });

interface AcceptanceCase {
  language: string;
  marker: string;
  file: string;
  setup: Array<[string, string]>;
  needle: string;
  javaHome?: string;
  startupTimeoutMs?: number;
}

const cases: AcceptanceCase[] = [
  {
    language: "go",
    marker: "go.mod",
    file: "main.go",
    setup: [
      ["go.mod", "module example.com/e2e\n\ngo 1.23\n"],
      [
        "main.go",
        [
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
      ],
    ],
    needle: "Greet())",
  },
  {
    language: "python",
    marker: "pyproject.toml",
    file: "main.py",
    setup: [
      ["pyproject.toml", "[project]\nname = \"e2e\"\nversion = \"0.0.0\"\n"],
      [
        "main.py",
        [
          "class Greeter:",
          "    def greet(self) -> str:",
          '        return "hi"',
          "",
          "def main() -> None:",
          "    g = Greeter()",
          "    print(g.greet())",
          "",
        ].join("\n"),
      ],
    ],
    needle: "greet())",
  },
  {
    language: "rust",
    marker: "Cargo.toml",
    file: "src/lib.rs",
    setup: [
      ["Cargo.toml", "[package]\nname = \"e2e\"\nversion = \"0.1.0\"\nedition = \"2021\"\n"],
      [
        "src/lib.rs",
        [
          "pub struct Greeter { pub name: String }",
          "",
          "impl Greeter {",
          '    pub fn greet(&self) -> String { format!("hi {}", self.name) }',
          "}",
          "",
          "pub fn run() {",
          '    let g = Greeter { name: "x".into() };',
          '    println!("{}", g.greet());',
          "}",
          "",
        ].join("\n"),
      ],
    ],
    needle: "greet());",
  },
  {
    language: "typescript",
    marker: "tsconfig.json",
    file: "main.ts",
    setup: [
      ["tsconfig.json", '{"compilerOptions":{"strict":true,"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext"},"include":["*.ts"]}\n'],
      [
        "main.ts",
        [
          "class Greeter {",
          "  constructor(public name: string) {}",
          '  greet(): string { return `hi ${this.name}`; }',
          "}",
          "",
          "const g = new Greeter('x');",
          "console.log(g.greet());",
          "",
        ].join("\n"),
      ],
    ],
    needle: "greet());",
  },
  {
    language: "java",
    marker: "pom.xml",
    file: "src/main/java/e2e/Main.java",
    setup: [
      [
        "pom.xml",
        '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>e2e</groupId><artifactId>e2e</artifactId><version>1.0</version></project>\n',
      ],
      [
        "src/main/java/e2e/Main.java",
        [
          "package e2e;",
          "",
          "public class Main {",
          "  static class Greeter {",
          "    String greet() { return \"hi\"; }",
          "  }",
          "  public static void main(String[] args) {",
          "    Greeter g = new Greeter();",
          "    System.out.println(g.greet());",
          "  }",
          "}",
          "",
        ].join("\n"),
      ],
    ],
    needle: "greet());",
    javaHome: "/opt/homebrew/opt/openjdk",
    startupTimeoutMs: 120_000,
  },
];

const only = process.env.PI_LSP_CASE;
const selected = only === undefined ? cases : cases.filter((item) => item.language === only);
const report: { capturedAt: string; platform: string; arch: string; cases: unknown[] } = {
  capturedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  cases: [],
};

for (const testCase of selected) {
  const created = await mkdtemp(join(tmpdir(), `pi-lsp-e2e-${testCase.language}-`));
  const root = await realpath(created);
  try {
    for (const [path, content] of testCase.setup) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    const serverConfig = {
      ...(testCase.javaHome === undefined ? {} : { javaHome: testCase.javaHome }),
      ...(testCase.language === "typescript" && process.env.PI_LSP_TS_TSSERVER !== undefined
        ? { initializationOptions: { tsserver: { path: process.env.PI_LSP_TS_TSSERVER } } }
        : {}),
    };
    const user = parseUserConfig(
      {
        masonBin: mason,
        servers: { [testCase.language]: serverConfig },
        maxServers: 1,
      },
      "/tmp/lsp.json",
    ).config;
    const config = mergeConfig(user, {}, root);
    const manager = new ServerManager({
      ownerId: `e2e-${testCase.language}`,
      agentDir: join(root, ".pi-lsp"),
      maxActive: 1,
      startupTimeoutMs: testCase.startupTimeoutMs ?? 60_000,
      javaStartupTimeoutMs: 120_000,
      idleTimeoutMs: 0,
      idleCheckMs: 0,
      env: process.env,
      logger: {
        error: (message) => console.error(message),
        warn: (message) => console.error(message),
        info: (message) => console.error(message),
        log: () => undefined,
      },
    });
    const query = new QueryService(manager);
    const context = { ownerId: `e2e-${testCase.language}`, worktreeRoot: root, agentDir: join(root, ".pi-lsp"), config, trusted: true };
    const text = testCase.setup.find(([path]) => path === testCase.file)?.[1] ?? "";
    const lines = text.split("\n");
    const lineIndex = lines.findIndex((line) => line.includes(testCase.needle));
    const lineText = lines[lineIndex];
    if (lineText === undefined) throw new Error(`cannot locate ${testCase.needle}`);
    const needleBase = testCase.needle.split("(")[0] ?? testCase.needle;
    const column = lineText.indexOf(needleBase) + 1;
    const base = { language: testCase.language, file: testCase.file, line: lineIndex + 1, column };
    const startedAt = Date.now();
    const result = {
      ...base,
      definition: await query.execute({ action: "definition", ...base }, context),
      hover: await query.execute({ action: "hover", ...base }, context),
      symbols: await query.execute({ action: "document_symbols", file: testCase.file }, context),
      diagnostics: await query.execute({ action: "diagnostics", file: testCase.file }, context),
      elapsedMs: Date.now() - startedAt,
      servers: manager.status().map((server) => ({ language: server.language, state: server.state, generation: server.generation })),
    };
    report.cases.push(result);
    console.log(JSON.stringify({ language: testCase.language, statuses: {
      definition: result.definition.status,
      hover: result.hover.status,
      symbols: result.symbols.status,
      diagnostics: result.diagnostics.status,
    }, elapsedMs: result.elapsedMs }));
    await manager.dispose();
    query.dispose();
  } finally {
    await rm(created, { recursive: true, force: true });
  }
}

const evidenceName = process.env.PI_LSP_EVIDENCE_NAME ?? "real-servers.json";
await writeFile(join(outputDir, evidenceName), `${JSON.stringify(report, null, 2)}\n`);
