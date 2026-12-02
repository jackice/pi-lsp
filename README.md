# pi-lsp

Pi extension for low-token, read-only semantic queries and file diagnostics through real language
servers. It does not modify Pi Core and does not depend on workflow, hashline, pi-ui, DAP, or
subagents at runtime.

Status: P0 implementation candidate. The frozen design and acceptance baseline is
[`docs/specs/pi-lsp-design-implementation-plan-v1.1.md`](docs/specs/pi-lsp-design-implementation-plan-v1.1.md).
See [`docs/acceptance/`](docs/acceptance/) for what is and is not yet verified.

## Scope

| P0 | Not in P0 |
|---|---|
| definition, type definition, implementation, references | completion, semantic highlighting |
| hover, document/workspace symbols | formatting |
| file diagnostics with freshness tracking | workspace-wide diagnostics |
| configurable per-session enablement | rename / code actions / workspace edits |
| Go, Python, Rust, TypeScript/JavaScript, Java | Windows |
| macOS/Linux | automatic server installation |

## Install

```sh
pi install npm:@jackice/pi-lsp@latest
```

No language server starts by default and no schema is sent to the model until the tool is enabled.
The extension never downloads or upgrades servers.

## Usage

Enable once in `~/.pi/agent/lsp.json`:

```json
{ "enabled": true }
```

Every real `session_start` (startup, new, resume, fork) then enables the tool without `/lsp on`.
Enabling does not start a language server; the first real query (or `warmOnEdit`) does. Project
`.pi/lsp.json` `enabled: false` still vetoes. A manual `/lsp off` lasts for the current session.

Per session:

```text
/lsp on
/lsp status
/lsp off
```

Or start a single run with the flag:

```sh
pi --lsp
```

Tool actions:

```json
{ "action": "definition", "file": "src/main.ts", "line": 12, "column": 7 }
{ "action": "references", "file": "src/main.ts", "line": 12, "column": 7, "limit": 20 }
{ "action": "hover", "file": "src/main.ts", "line": 12, "column": 7 }
{ "action": "document_symbols", "file": "src/main.ts" }
{ "action": "workspace_symbols", "query": "Greeter", "file": "src/main.ts" }
{ "action": "diagnostics", "file": "src/main.ts" }
{ "action": "status" }
{ "action": "reload", "file": "src/main.ts" }
{ "action": "page", "cursor": "..." }
```

`file` is workspace-relative. `line` and `column` are 1-based; `column` counts Unicode code points.
Results are capped at 100 items and a 6 KiB soft / 12 KiB hard UTF-8 output budget. Truncated results
carry a session-bound cursor; cursors expire after 120 seconds and are invalidated by reload or file
changes.

## Configuration

User config: `~/.pi/agent/lsp.json`. Project config: `<worktree>/.pi/lsp.json`, limited to disabling
features and declaring roots. See [`docs/configuration.md`](docs/configuration.md) for fields,
discovery order, trust rules, Mason, Java/JDT LS requirements, and rich UI options.

## Diagnostics semantics

`fresh` means the result matches the synced document version. `unverified`, `pending`, and `stale`
are never reported as zero diagnostics. A timeout or empty cache does not mean the file is clean;
use the project build/test for authoritative verification.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm run test:unit
npm run test:protocol
npm run test:integration
npm run build
```

Real-server evidence:

```sh
npx tsx scripts/acceptance/real-servers.ts
npx tsx scripts/acceptance/bench.ts
```

Configurable activation evidence (real Pi + faux provider):

```sh
node scripts/acceptance/configurable-activation.mjs
node scripts/acceptance/configurable-rpc.mjs
PI_LSP_BASELINE_DIST=/path/to/baseline/dist/index.js node scripts/acceptance/activation-perf.mjs
```

## Optional rich UI

The text path is complete. In a TUI with `@jackice/pi-ui` ≥ 0.9.1, results render through
`@jackice/pi-ui/views/lsp`; otherwise a bounded plain-text fallback is used for the session.
