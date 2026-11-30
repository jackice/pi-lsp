import type { LanguageId } from "../config.js";
import type { LanguageAdapter } from "./types.js";

const GO: LanguageAdapter = {
  id: "go",
  extensions: [".go"],
  rootMarkers: ["go.work", "go.mod"],
  defaultCommand: ["gopls", "serve"],
};

const PYTHON: LanguageAdapter = {
  id: "python",
  extensions: [".py", ".pyi"],
  rootMarkers: ["pyrightconfig.json", "pyproject.toml", "setup.cfg", "setup.py"],
  defaultCommand: ["basedpyright-langserver", "--stdio"],
  alternativeCommands: [["pyright-langserver", "--stdio"]],
};

const RUST: LanguageAdapter = {
  id: "rust",
  extensions: [".rs"],
  rootMarkers: ["Cargo.toml"],
  defaultCommand: ["rust-analyzer"],
  workspaceMarker: (content) => /^\s*\[workspace\]/m.test(content),
};

const TYPESCRIPT: LanguageAdapter = {
  id: "typescript",
  extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
  defaultCommand: ["typescript-language-server", "--stdio"],
};

const JAVA: LanguageAdapter = {
  id: "java",
  extensions: [".java"],
  rootMarkers: ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
  defaultCommand: ["jdtls"],
  lowestServerJava: 21,
};

export const ADAPTERS: Readonly<Record<LanguageId, LanguageAdapter>> = {
  go: GO,
  python: PYTHON,
  rust: RUST,
  typescript: TYPESCRIPT,
  java: JAVA,
};

const EXTENSION_MAP: Readonly<Record<string, LanguageId>> = Object.fromEntries(
  Object.values(ADAPTERS).flatMap((adapter) => adapter.extensions.map((extension) => [extension, adapter.id] as const)),
);

export function detectLanguage(filePath: string): LanguageId | undefined {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return undefined;
  return EXTENSION_MAP[lower.slice(dot)];
}

export function adapterFor(language: LanguageId): LanguageAdapter {
  return ADAPTERS[language];
}
