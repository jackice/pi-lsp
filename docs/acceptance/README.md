# Acceptance evidence

The frozen contract is [`../specs/pi-lsp-design-implementation-plan-v1.1.md`](../specs/pi-lsp-design-implementation-plan-v1.1.md).
Every claim below names the command that produced it.

## G0 — seams and versions

| Evidence | Command |
|---|---|
| Environment/version matrix | recorded in `G0/environment.json` |
| Five-language initialize | `node scripts/g0/handshake.mjs …` (see `G0.md`) |
| Provider schema on/off/manual | `PAYLOAD_FILE=… pi …` (see `G0.md`) |
| Real extension registration | `node scripts/g0/probe-extension-load.mjs` |
| Process group reclamation | `node scripts/g0/probe-process-group.mjs` |
| Live tool call in Pi | `pi --lsp -p "Call the lsp tool …"` → `G0/live-tool-call.jsonl` |

Status: PARTIAL. SIGKILL cleanup, TUI PTY replay, and real hashline events are not yet evidenced.

## G1 — mock/unit/protocol

`npm run typecheck && npm run lint && npm run test:unit && npm run test:protocol` passed locally with
112 tests. See repository CI and the commands in the release report.

## G2 — real servers

`npx tsx scripts/acceptance/real-servers.ts` → `G2/real-servers.json`.

Go, Python, Rust, TypeScript, and Java each returned definition, hover, document symbols, and
diagnostics on macOS arm64. TS/Java push diagnostics lack a version and are therefore `unverified`.
Java ran on JDK 26 with an exclusive generated data directory.

Linux x64 has not been run; G2 is not complete until it is.

## G3 — resources and latency

`npx tsx scripts/acceptance/bench.ts` → `G3/bench.json`.

- 30 warm definition queries: p95 1.05 ms (client + fake server), 0 failures.
- 100 start/dispose lifecycles: `aliveAfter: 0`.

Fault injection, 1-second auto-feedback deadline under a real edit, cursor invalidation matrix, and
Token A/B are not yet complete.

## G4 — release

Not run. `npm pack --dry-run`, clean install/uninstall, and rollback remain required.
