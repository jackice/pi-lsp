# Linux x64 verification

Environment: Docker `node:22-bookworm-slim`, `--platform linux/amd64`, emulated on macOS arm64.

## Unit/protocol

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm run lint
npm run test:unit
npm run test:protocol
```

| Step | Result |
|---|---|
| typecheck | pass |
| lint | pass |
| test:unit | 13 files, 100 tests pass |
| test:protocol | 2 files, 22 tests pass |

Protocol/manager tests cover process-group termination, spawn failure, crash recovery, bounded
shutdown hooks, and singleflight lifecycle on Linux x64.

## Real language servers

`docs/acceptance/G2/linux-x64-real-servers.json`; each language ran cold definition, hover, document
symbols, diagnostics, a file modification, diagnostics again, then server disposal.

| Language | Server | definition | hover | symbols | diagnostics | after modification |
|---|---|---|---|---|---|---|
| Go | gopls v0.21.0 (Go 1.26.5) | ok | ok | ok | ok/fresh | ok/fresh |
| Python | basedpyright 1.39.9 | ok | ok | ok | ok/fresh | ok/fresh |
| Rust | rust-analyzer 1.100.1 | ok | ok | ok | ok/fresh | ok/fresh |
| TypeScript | typescript-language-server 5.3.0 / TS 5.9.3 | ok | ok | ok | partial/unverified | partial/unverified |
| Java | JDT LS 1.60.0-SNAPSHOT / Temurin 21.0.13.1 | ok | ok | ok | partial/unverified | partial/unverified |

TS and Java push diagnostics carry no version, so `unverified` is the expected result; neither is
reported as clean.
