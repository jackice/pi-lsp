# Linux x64 unit/protocol verification

Environment: Docker `node:22-bookworm-slim`, `--platform linux/amd64`, emulated on macOS arm64.
Command:

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm run lint
npm run test:unit
npm run test:protocol
```

Result:

| Step | Result |
|---|---|
| typecheck | pass |
| lint | pass |
| test:unit | 13 files, 100 tests pass |
| test:protocol | 2 files, 22 tests pass |

The protocol/manager tests include process-group termination, spawn failure, crash recovery, bounded
shutdown hooks, and singleflight lifecycle on Linux x64. Real language-server coverage on Linux x64
is limited to TypeScript (`linux-x64-typescript.json`); Go/Python/Rust/Java are NOT_RUN.
