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
126 tests. See repository CI and the commands in the release report.

## G2 — real servers

`npx tsx scripts/acceptance/real-servers.ts` → `G2/real-servers.json`.

Go, Python, Rust, TypeScript, and Java each returned definition, hover, document symbols, and
diagnostics on macOS arm64. TS/Java push diagnostics lack a version and are therefore `unverified`.
Java ran on JDK 26 with an exclusive generated data directory.

Linux x64 has not been run; G2 is not complete until it is.

## G3 — resources and latency

`npx tsx scripts/acceptance/bench.ts` → `G3/bench.json`.

- 30 warm definition queries: p95 0.65 ms (client + fake server), 0 failures.
- 100 start/dispose lifecycles: `aliveAfter: 0`, median 22.75 ms, p95 28.42 ms.
- Post-READY crash recovery, in-use document protection, byte-budgeted paging, and hashline
  `structuredContent` preservation are covered by the suite.

Fault injection, 1-second auto-feedback deadline under a real edit, cursor invalidation matrix, and
Token A/B are not yet complete.

## G4 — release

`npm pack` → extracted package → `pi install <dir>` in a clean `--agent-dir`, then:

- `pi list` showed only the package.
- Live `lsp status` returned "no language servers running".
- Live `lsp definition` on a real Go fixture returned `main.go:7:18` through the installed package.
- `pi remove` left Pi working (`agent_end`, exit 0).

Evidence: `G4/clean-install.json` (`@jackice/pi-lsp@0.1.0` tarball SHA-256
`9c3eb20cf6225263709a471d5e69dd61e0a8685f68405ab68e6c54376b4dd22d`). This is a local-directory
install of an extracted npm tarball; registry install, rollback rehearsal, U08 with pi-tool-ui
1.2.3, and final signing are still NOT_RUN.
