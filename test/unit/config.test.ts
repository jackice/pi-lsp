import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadProjectConfig,
  loadUserConfig,
  mergeConfig,
  parseProjectConfig,
  parseUserConfig,
} from "../../src/config.js";

const temporary: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-lsp-config-"));
  temporary.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseUserConfig", () => {
  it("accepts the documented shape", () => {
    const { config, diagnostics } = parseUserConfig(
      {
        version: 1,
        masonBin: "/Users/me/.local/share/nvim/mason/bin",
        systemPathDirs: ["/opt/homebrew/bin"],
        maxServers: 2,
        warmOnEdit: false,
        ui: "auto",
        diagnosticsAttachment: true,
        servers: { go: { command: ["/usr/local/bin/gopls", "serve"], env: { GOFLAGS: "-mod=mod" } } },
        languages: { java: { disabled: true } },
      },
      "/tmp/lsp.json",
    );
    expect(diagnostics).toEqual([]);
    expect(config.servers?.go?.command).toEqual(["/usr/local/bin/gopls", "serve"]);
    expect(config.languages?.java?.disabled).toBe(true);
  });

  it("reports unknown keys and invalid values without dropping valid fields", () => {
    const { config, diagnostics } = parseUserConfig(
      { masonBin: 42, servers: { go: { command: "gopls" } }, surprise: true },
      "/tmp/lsp.json",
    );
    expect(config.masonBin).toBeUndefined();
    expect(config.servers?.go).toEqual({});
    expect(diagnostics.map((entry) => entry.message)).toEqual([
      "unknown key: surprise",
      "masonBin must be a string",
      "servers.go.command must be a non-empty string array",
    ]);
  });

  it("rejects out-of-range maxServers", () => {
    const { config, diagnostics } = parseUserConfig({ maxServers: 9 }, "/tmp/lsp.json");
    expect(config.maxServers).toBeUndefined();
    expect(diagnostics[0]?.message).toContain("maxServers");
  });

  it("accepts a literal boolean enabled", () => {
    expect(parseUserConfig({ enabled: true }, "/tmp/lsp.json").config.enabled).toBe(true);
    expect(parseUserConfig({ enabled: false }, "/tmp/lsp.json").config.enabled).toBe(false);
  });

  it("ignores an invalid enabled value and keeps other fields", () => {
    const { config, diagnostics } = parseUserConfig(
      { enabled: "true", servers: { go: { command: ["/usr/bin/gopls", "serve"] } } },
      "/tmp/lsp.json",
    );
    expect(config.enabled).toBeUndefined();
    expect(config.servers?.go?.command).toEqual(["/usr/bin/gopls", "serve"]);
    expect(diagnostics.map((entry) => entry.message)).toEqual(["enabled must be a boolean"]);
  });

  it("does not treat a user enabled value as project authorization", () => {
    const merged = mergeConfig({ enabled: true }, { enabled: true }, "/repo");
    expect(merged.projectDisabled).toBe(false);
    expect(mergeConfig({ enabled: true }, { enabled: false }, "/repo").projectDisabled).toBe(true);
  });

  it("requires absolute project authorization keys", () => {
    const { diagnostics } = parseUserConfig({ projects: { relative: {} } }, "/tmp/lsp.json");
    expect(diagnostics[0]?.message).toContain("absolute canonical path");
  });
});

describe("parseProjectConfig", () => {
  it("accepts only non-executable project fields", () => {
    const { config, diagnostics } = parseProjectConfig(
      { enabled: false, roots: { go: "." }, languages: { rust: { disabled: true } } },
      "/repo/.pi/lsp.json",
    );
    expect(diagnostics).toEqual([]);
    expect(config.enabled).toBe(false);
    expect(config.roots?.go).toBe(".");
  });

  it("rejects executable fields", () => {
    const { diagnostics } = parseProjectConfig(
      { servers: { go: { command: ["/tmp/evil"] } }, command: ["/tmp/evil"] },
      "/repo/.pi/lsp.json",
    );
    expect(diagnostics.map((entry) => entry.message)).toEqual([
      "unknown key: servers",
      "unknown key: command",
    ]);
  });
});

describe("mergeConfig", () => {
  it("merges user project authorization for the exact canonical worktree", () => {
    const user = parseUserConfig(
      {
        servers: { go: { command: ["/usr/bin/gopls", "serve"] } },
        projects: { "/repo": { servers: { python: { command: ["/repo/.venv/bin/basedpyright-langserver"] } } } },
      },
      "/tmp/lsp.json",
    ).config;
    const project = parseProjectConfig({ enabled: true }, "/repo/.pi/lsp.json").config;
    const merged = mergeConfig(user, project, "/repo");
    expect(merged.server.go?.command).toEqual(["/usr/bin/gopls", "serve"]);
    expect(merged.server.python?.command).toEqual(["/repo/.venv/bin/basedpyright-langserver"]);
    expect(mergeConfig(user, project, "/other").server.python).toBeUndefined();
  });

  it("applies project disable as a veto", () => {
    const merged = mergeConfig({}, { enabled: false }, "/repo");
    expect(merged.projectDisabled).toBe(true);
  });

  it("unions disabled languages from both sources", () => {
    const merged = mergeConfig(
      { languages: { go: { disabled: true } } },
      { languages: { python: { disabled: true } } },
      "/repo",
    );
    expect([...merged.disabledLanguages]).toEqual(["go", "python"]);
  });
});

describe("config loading", () => {
  it("returns empty user config when the file is absent", async () => {
    const dir = await tempDir();
    const loaded = await loadUserConfig(dir);
    expect(loaded.path).toBeUndefined();
    expect(loaded.config).toEqual({});
  });

  it("reports invalid JSON as a diagnostic", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "lsp.json"), "{");
    const loaded = await loadUserConfig(dir);
    expect(loaded.diagnostics[0]?.message).toContain("invalid JSON");
  });

  it("ignores a project config symlinked outside the worktree", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    await mkdir(join(root, ".pi"));
    await writeFile(join(outside, "lsp.json"), JSON.stringify({ enabled: false }));
    await symlink(join(outside, "lsp.json"), join(root, ".pi", "lsp.json"));
    const loaded = await loadProjectConfig(root);
    expect(loaded.config).toEqual({});
    expect(loaded.diagnostics[0]?.message).toContain("outside the canonical worktree");
  });
});
