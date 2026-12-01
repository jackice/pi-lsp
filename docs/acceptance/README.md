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
156 tests. See repository CI and the commands in the release report.

## G2 — real servers

`npx tsx scripts/acceptance/real-servers.ts` → `G2/real-servers.json`.

Go, Python, Rust, TypeScript, and Java each returned definition, hover, document symbols,
diagnostics, a file modification, and post-modification diagnostics on both macOS arm64 and Linux
x64. TS/Java push diagnostics lack a version and are therefore `unverified`; they are never shown as
clean. Java runs with an exclusive generated data directory and JDK 21+/26.

Linux evidence: `G2/linux-x64-real-servers.json` and `G2/linux-x64-tests.md` (emulated
`linux/amd64` container). G2 now covers both declared platforms.

## G3 — resources and latency

`npx tsx scripts/acceptance/bench.ts` → `G3/bench.json`.

- 30 warm definition queries: p95 0.62 ms (client + fake server), 0 failures.
- 100 start/dispose lifecycles: `aliveAfter: 0`, median 23.62 ms, p95 26.18 ms.
- Post-READY crash recovery, in-use document protection, byte-budgeted paging, hashline
  `structuredContent` preservation, protocol-fatal teardown, bounded shutdown hooks, spawn errors,
  target-hash cursor invalidation, and 12 KiB final output bounds are covered by the suite.
- Token A/B (`G3/token-ab.json`): 5 tasks × 3 rounds × 2 arms, model `gpt-6-luna`. A native tools:
  12/15 correct, median 2452 tokens. B native+lsp: 12/15 correct, median 2820 tokens. No token
  benefit was observed on these small tasks; correctness was equal. Savings are not claimed.

Fault injection, 1-second auto-feedback deadline under a real edit, cursor invalidation matrix, and
Token A/B are not yet complete.

## G4 — release

`npm pack` → extracted package → `pi install <dir>` in a clean `--agent-dir`, then:

- `pi list` showed only the package.
- Live `lsp definition` on a real Go fixture returned `main.go:7:18` through the installed package.
- `pi remove` left Pi working (`agent_end`, exit 0).

Evidence: `G4/clean-install.json` (`@jackice/pi-lsp@0.1.0` tarball SHA-256
`8a7552c52f43e625d37ccc455a809b363796486e9e1e6aec5648d5dec1a1fa87`). This is a local-directory
install of an extracted npm tarball; registry install, rollback rehearsal, U08 with pi-tool-ui
1.2.3 coexistence and rollback are evidenced in `G4/u08.json` (JSON-mode execution; visual TUI and
exact peer resolution still NOT_RUN).

JDT LS data directories have exclusive allocation/release and 24h stale-reclaim tests in
`test/unit/jdtls-data.test.ts`; live Java start/stop is covered in G2.

Real hashline events (update/no-op/error) are in `LT11/real-hashline.md`; success appends fresh
diagnostics while preserving `details`, no-op/error append nothing.

LT19 `/new` ×3, `/reload`, resume and fork are in `LT19/session-lifecycle.md`.

Production `dotfiles/pi/.pi/agent` integration evidence is in `G4/production-integration.json`
(Plan Mode disabled, pi-lsp 0.1.9, pi-ui 0.9.1, live Go definition).

LT06/LT07/LT12/LT18 variant coverage is listed in `LT-matrix.md`.

RPC direct tool/new-owner evidence is in `RPC/rpc.md`; RPC mid-tool abort is a documented host
limitation in `RPC/abort.md`. Live JDT LS data-dir allocation/removal is in
`G2/java-data-dir.json`; headless pi-ui load count is in `U/u07-headless.json`.

U06/U07 heap and startup proxies are in `U/u06-u07.md`; U08 coexistence/visual cards are in
`U/u08-coexistence.md` (exact peer and duplicate-pi-ui memory are NOT_RUN).

Rich UI PTY evidence is in `U/pty-rich-ui.md`: definition card, Ctrl+O, resize to 80×30, error card,
history replay, and no-pi-ui text fallback in real tmux PTYs.

Registry release: `@jackice/pi-lsp@0.1.9` is published on npm `latest` and verified with
`pi install npm:@jackice/pi-lsp`, a live Go definition (`main.go:7:18`), PTY rich UI, and `pi remove`. Evidence:
`G4/registry-install.json` (shasum `68606d51ad45a86caf984baea7eb75078309de59`).
