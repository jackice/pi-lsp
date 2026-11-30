# pi-lsp

Pi extension that provides low-token static semantic queries and file diagnostics through language servers.

Status: implementation in progress. The frozen design and acceptance baseline is
[`docs/specs/pi-lsp-design-implementation-plan-v1.1.md`](docs/specs/pi-lsp-design-implementation-plan-v1.1.md).

## Scope

P0: read-only semantic queries, file diagnostics, version synchronization, explicit per-owner
enablement, macOS/Linux, and the languages Go, Python, Rust, TypeScript/JavaScript, and Java.

Not in P0: completion, semantic highlighting, formatting, arbitrary RPC, automatic server
installation, workspace-wide diagnostics, rename/workspace edits, and Windows.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm run test:unit
npm run test:protocol
```

No language server starts unless a session explicitly enables `lsp`.
