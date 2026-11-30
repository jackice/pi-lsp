#!/usr/bin/env node
import { discoverAndLoadExtensions, createExtensionRuntime, createEventBus } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const entry = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");
const result = await discoverAndLoadExtensions([entry], process.cwd(), "/tmp/pi-lsp-g0-agentdir", createEventBus(), createExtensionRuntime());
const extension = result.extensions.find((item) => item.resolvedPath === entry || item.path === entry) ?? result.extensions[0];
const tool = extension?.tools.get("lsp");
const output = {
  entry,
  errors: result.errors,
  warnings: result.warnings ?? [],
  extensionPath: extension?.path,
  tool: tool === undefined ? null : {
    name: tool.definition.name,
    defaultActive: tool.definition.defaultActive,
    exposure: tool.definition.exposure,
    hasParameters: typeof tool.definition.parameters === "object",
    hasExecute: typeof tool.definition.execute === "function",
    hasRenderer: typeof tool.definition.renderResult === "function",
  },
  commands: [...(extension?.commands.keys() ?? [])],
  flags: [...(extension?.flags.keys() ?? [])],
  handlers: [...(extension?.handlers.keys() ?? [])],
};
console.log(JSON.stringify(output, null, 2));
if (output.errors.length > 0 || tool === undefined) process.exitCode = 1;
