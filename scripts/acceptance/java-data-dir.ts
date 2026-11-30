#!/usr/bin/env node
/** Live JDT LS data-dir allocation/removal across one generation. */
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeConfig, parseUserConfig } from "../../src/config.js";
import { QueryService } from "../../src/core/query.js";
import { ServerManager } from "../../src/core/server-manager.js";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const created = await realpath(await mkdtemp(join(tmpdir(), "pi-lsp-java-dir-")));
const root = created;
const agentDir = join(root, ".agent");
try {
  await mkdir(join(root, "src/main/java/e2e"), { recursive: true });
  await writeFile(join(root, "pom.xml"), '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>e2e</groupId><artifactId>e2e</artifactId><version>1.0</version></project>\n');
  await writeFile(join(root, "src/main/java/e2e/Main.java"), "package e2e;\n\npublic class Main {\n  static class Greeter {\n    String greet() { return \"hi\"; }\n  }\n  public static void main(String[] args) {\n    Greeter g = new Greeter();\n    System.out.println(g.greet());\n  }\n}\n");
  const user = parseUserConfig({
    masonBin: join(process.env.HOME ?? "", ".local/share/nvim/mason/bin"),
    servers: { java: { javaHome: "/opt/homebrew/opt/openjdk" } },
    maxServers: 1,
  }, "/tmp/lsp.json").config;
  const config = mergeConfig(user, {}, root);
  const manager = new ServerManager({ ownerId: "java-dir", agentDir, maxActive: 1, startupTimeoutMs: 120_000, javaStartupTimeoutMs: 120_000, idleTimeoutMs: 0, idleCheckMs: 0, env: process.env });
  const query = new QueryService(manager);
  const context = { ownerId: "java-dir", worktreeRoot: root, agentDir, config, trusted: true };
  const result = await query.execute({ action: "definition", file: "src/main/java/e2e/Main.java", line: 9, column: 28 }, context);
  const cacheRoot = join(agentDir, "cache/pi-lsp/jdtls");
  const before = await readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
  const dirsBefore = before.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const locksBefore = before.filter((entry) => entry.isFile()).map((entry) => entry.name);
  await manager.dispose();
  query.dispose();
  const after = await readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
  const report = {
    capturedAt: new Date().toISOString(),
    platform: `${process.platform}/${process.arch}`,
    queryStatus: result.status,
    dirsBefore,
    locksBefore,
    dirsAfter: after.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    locksAfter: after.filter((entry) => entry.isFile()).map((entry) => entry.name),
  };
  await mkdir(join(repo, "docs/acceptance/G2"), { recursive: true });
  await writeFile(join(repo, "docs/acceptance/G2/java-data-dir.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
} finally {
  await rm(created, { recursive: true, force: true });
}
