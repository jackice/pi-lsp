import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectLanguage } from "../../src/adapters/registry.js";
import { resolveWorkspaceRoot } from "../../src/adapters/root.js";
import { ADAPTERS } from "../../src/adapters/registry.js";
import { clearResolutionCache, resolveServer } from "../../src/adapters/resolve.js";
import { mergeConfig, parseUserConfig } from "../../src/config.js";

const temporary: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-lsp-root-"));
  temporary.push(dir);
  return dir;
}

async function touch(path: string, content = ""): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

afterEach(async () => {
  clearResolutionCache();
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("detectLanguage", () => {
  it("maps extensions case-insensitively", () => {
    expect(detectLanguage("a/b/main.GO")).toBe("go");
    expect(detectLanguage("/tmp/x.pyi")).toBe("python");
    expect(detectLanguage("/tmp/x.tsx")).toBe("typescript");
    expect(detectLanguage("/tmp/x.java")).toBe("java");
    expect(detectLanguage("/tmp/x.txt")).toBeUndefined();
  });
});

describe("resolveWorkspaceRoot", () => {
  it("prefers go.work over a nested go.mod", async () => {
    const root = await tempDir();
    await touch(join(root, "go.work"));
    await touch(join(root, "sub", "go.mod"), "module example.com/sub\n");
    await touch(join(root, "sub", "main.go"), "package main\n");
    const result = await resolveWorkspaceRoot(ADAPTERS.go, join(root, "sub", "main.go"), root);
    expect(result).toMatchObject({ ok: true, value: { root, marker: "go.work" } });
  });

  it("falls back to the nearest go.mod", async () => {
    const root = await tempDir();
    await touch(join(root, "sub", "go.mod"), "module example.com/sub\n");
    await touch(join(root, "sub", "main.go"), "package main\n");
    const result = await resolveWorkspaceRoot(ADAPTERS.go, join(root, "sub", "main.go"), root);
    expect(result).toMatchObject({ ok: true, value: { root: join(root, "sub"), marker: "go.mod" } });
  });

  it("uses the workspace Cargo.toml instead of a member", async () => {
    const root = await tempDir();
    await touch(join(root, "Cargo.toml"), "[workspace]\nmembers = [\"crates/a\"]\n");
    await touch(join(root, "crates", "a", "Cargo.toml"), "[package]\nname = \"a\"\n");
    await touch(join(root, "crates", "a", "src", "lib.rs"), "pub fn a() {}\n");
    const result = await resolveWorkspaceRoot(ADAPTERS.rust, join(root, "crates", "a", "src", "lib.rs"), root);
    expect(result).toMatchObject({ ok: true, value: { root, marker: "Cargo.toml" } });
  });

  it("stops at the worktree boundary", async () => {
    const root = await tempDir();
    const nested = join(root, "project");
    await mkdir(nested, { recursive: true });
    await touch(join(root, "tsconfig.json"), "{}");
    await touch(join(nested, "index.ts"), "export {};\n");
    const result = await resolveWorkspaceRoot(ADAPTERS.typescript, join(nested, "index.ts"), nested);
    expect(result.ok).toBe(false);
  });

  it("rejects files outside the worktree", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    await touch(join(outside, "a.py"), "x = 1\n");
    const result = await resolveWorkspaceRoot(ADAPTERS.python, join(outside, "a.py"), root);
    expect(result).toMatchObject({ ok: false, code: "E_FILE" });
  });
});

describe("resolveServer", () => {
  it("finds a mason-installed server", async () => {
    const root = await tempDir();
    const mason = await tempDir();
    const bin = join(mason, "nvim", "mason", "bin");
    await mkdir(bin, { recursive: true });
    const program = join(bin, "gopls");
    await writeFile(program, "#!/bin/sh\n");
    await chmod(program, 0o755);
    const config = mergeConfig({ masonBin: bin }, {}, root);
    const result = await resolveServer({
      language: "go",
      worktreeRoot: root,
      config,
      trusted: true,
      agentDir: root,
      env: { PATH: "" },
    });
    expect(result).toMatchObject({ ok: true, value: { source: "mason", args: ["serve"] } });
  });

  it("reports a missing server with an install hint", async () => {
    const root = await tempDir();
    const result = await resolveServer({
      language: "go",
      worktreeRoot: root,
      config: mergeConfig({}, {}, root),
      trusted: true,
      agentDir: root,
      env: { PATH: "", XDG_DATA_HOME: join(root, "no-mason") },
    });
    expect(result).toMatchObject({ ok: false, code: "E_NOT_FOUND" });
    expect(result.ok ? "" : result.message).toContain("install gopls");
  });

  it("denies a project-local executable without explicit authorization", async () => {
    const root = await tempDir();
    const program = join(root, "node_modules", ".bin", "typescript-language-server");
    await touch(program, "#!/bin/sh\n");
    await chmod(program, 0o755);
    const config = mergeConfig({}, {}, root);
    const result = await resolveServer({
      language: "typescript",
      worktreeRoot: root,
      config,
      trusted: true,
      agentDir: root,
      env: { PATH: "", XDG_DATA_HOME: join(root, "no-mason") },
    });
    expect(result).toMatchObject({ ok: false, code: "E_NOT_FOUND" });
  });

  it("allows an authorized project-local executable in a trusted worktree", async () => {
    const root = await tempDir();
    const canonicalRoot = await realpath(root);
    const program = join(canonicalRoot, ".venv", "bin", "basedpyright-langserver");
    await touch(program, "#!/bin/sh\n");
    await chmod(program, 0o755);
    const user = parseUserConfig(
      { projects: { [canonicalRoot]: { servers: { python: { command: [program, "--stdio"] } } } } },
      "/tmp/lsp.json",
    ).config;
    const result = await resolveServer({
      language: "python",
      worktreeRoot: root,
      config: mergeConfig(user, {}, await realpath(root)),
      trusted: true,
      agentDir: root,
      env: { PATH: "" },
    });
    expect(result).toMatchObject({ ok: true, value: { source: "explicit", args: ["--stdio"] } });
  });

  it("rejects an authorized project-local executable in an untrusted worktree", async () => {
    const root = await tempDir();
    const program = join(root, ".venv", "bin", "basedpyright-langserver");
    await touch(program, "#!/bin/sh\n");
    await chmod(program, 0o755);
    const canonicalRoot = await realpath(root);
    const user = parseUserConfig(
      { projects: { [canonicalRoot]: { servers: { python: { command: [program] } } } } },
      "/tmp/lsp.json",
    ).config;
    const result = await resolveServer({
      language: "python",
      worktreeRoot: root,
      config: mergeConfig(user, {}, await realpath(root)),
      trusted: false,
      agentDir: root,
      env: { PATH: "", XDG_DATA_HOME: join(root, "no-mason") },
    });
    expect(result).toMatchObject({ ok: false, code: "E_TRUST" });
  });

  it("does not let a global bare command authorize a worktree executable", async () => {
    const root = await tempDir();
    const bin = join(root, ".venv", "bin");
    const program = join(bin, "basedpyright-langserver");
    await touch(program, "#!/bin/sh\n");
    await chmod(program, 0o755);
    const user = parseUserConfig(
      {
        servers: { python: { command: ["basedpyright-langserver", "--stdio"] } },
        systemPathDirs: [bin],
      },
      "/tmp/lsp.json",
    ).config;
    const result = await resolveServer({
      language: "python",
      worktreeRoot: root,
      config: mergeConfig(user, {}, root),
      trusted: true,
      agentDir: root,
      env: { PATH: "", XDG_DATA_HOME: join(root, "no-mason") },
    });
    expect(result).toMatchObject({ ok: false, code: "E_DENIED" });
  });

  it("caches by config fingerprint", async () => {
    const root = await tempDir();
    const bin = await tempDir();
    const program = join(bin, "gopls");
    await touch(program, "#!/bin/sh\n");
    await chmod(program, 0o755);
    const config = mergeConfig({ masonBin: bin }, {}, root);
    const request = {
      language: "go" as const,
      worktreeRoot: root,
      config,
      trusted: true,
      agentDir: root,
      env: { PATH: "" },
    };
    const first = await resolveServer(request);
    await rm(program);
    const second = await resolveServer(request);
    expect(first).toEqual(second);
    expect(second.ok).toBe(true);
  });
});
