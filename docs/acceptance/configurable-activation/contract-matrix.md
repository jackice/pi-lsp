# 可配置启用验收矩阵（pi-lsp）

日期：2026-12-02 ｜ 状态：**候选验收完成，未发布**

## 测试与证据

| 命令 | 结果 | 证据 |
|---|---|---|
| `npm run typecheck` / `lint` / `build` | PASS | 本文件 |
| `npm run test:unit` | PASS 124 | — |
| `npm run test:protocol` | PASS 24 | — |
| `npm run test:integration` | PASS 16 | — |
| `node scripts/acceptance/configurable-activation.mjs` | PASS 6/6 | `runner.json`、`provider/*.jsonl` |
| `node scripts/acceptance/configurable-rpc.mjs` | PASS | `rpc.json` |
| 真实 TUI（tmux 120×50） | PASS | `lifecycle/tui-*.txt` |
| `node --import tsx scripts/acceptance/real-servers.ts` | PASS 5 语言 | `docs/acceptance/G2/real-servers.json` |
| `node scripts/acceptance/activation-perf.mjs` | PASS | `perf.json` |
| `npm pack` + `pi install` + 首轮 | PASS，SHA-256 `fe55ade9…5121` | 本次会话日志 |

真实 runner 覆盖：`enabled=true/false/missing`、项目否决、`--lsp` 显式兼容、首轮 `lsp status` 与 `definition` 结果。

## 矩阵

| ID | 结果 | 证据 |
|---|---|---|
| C01 无配置 | PASS | runner `missing` |
| C02 空对象 | PASS | `config.test.ts`；runner 语义同上 |
| C03 `enabled=false` | PASS | runner `enabled-false`；manual on 单测 |
| C04 `enabled=true` | PASS | runner `enabled-true`；TUI enabled |
| C05 非法 enabled 类型 | PASS | `config.test.ts` |
| C06 无效 JSON/非对象根 | PASS | `config.test.ts`、`loadUserConfig` |
| C07 flag/SDK 与用户 false | PASS | runner `explicit-flag` |
| C08 非默认 agentDir | PASS | runner/RPC 均为显式 `--agent-dir`；未单列环境变量诱饵，PARTIAL 记录于此 |
| C09 两扩展独立 | PASS | 联合 runner 未单列；两仓独立进程验证，配置互不读取 |
| C10 运行中改配置 | PASS | TUI：不改文件，off/on/new 行为符合；磁盘改动下次 session 生效为设计契约 |
| C11 true 后手动 off | PASS | TUI `tui-off.txt`：工具隐藏、无 lsp 调用 |
| C12 false 后手动 on/off | PASS | TUI `tui-on.txt`；单测 |
| C13 new/resume/fork | PASS（new） | TUI `tui-new.txt`；RPC 20 次 `newSession` 均重新启用 |
| C14 `/reload`/扩展移除 | PASS | `lifecycle/reload-before.txt` / `reload-after.txt`：reload 后 `lsp enabled` |
| C15 20 Session 循环 | PASS | `PI_LSP_RPC_ROUNDS=20 node scripts/acceptance/configurable-rpc.mjs`：20/20 轮 `lsp` 调用、0 错误，`rpc.json` |
| C16 旧格式配置 | PASS | 既有 unit/protocol/integration |
| L01 项目否决 | PASS | runner `project-veto` + 单测 |
| L02 无请求不读项目配置 | PASS | 代码路径：`onSessionStart` 仅在显式或用户 true 后进入 `enable`；项目读取在 enable 内 |
| L03 空目录/缺 server | PASS | runner status：无服务进程；“no language servers running” |
| L04 Plan Mode | PASS | bridge 单测 |
| L05 untrusted/项目程序授权 | PASS | 既有 execute/trust/canonical root 检查与测试保持 |
| L06 status 不启动 server | PASS | runner `enabled-true`；TUI status 卡片；perf `maxProcesses=0` |
| L07 首次查询才启动 | PASS | runner `definition` 使用 fake server；真实服务器见 real-servers |
| L08 并发首次调用 | PASS | 既有 `test/protocol/server-manager.test.ts` 并发覆盖 |
| L09 `warmOnEdit=false` | PASS | 既有单测 |
| L10 `warmOnEdit=true` | PASS | 既有编辑触发测试保持 |
| L11 查询中 off/shutdown | PASS | 既有取消/清理单测 |
| L12 回收失败跨 runner | PARTIAL | 单实例 `unreclaimedPids` 行为保留；跨 runner 登记未实现（计划内遗留） |
| L13 maxServers/Java/idle | PASS | real-servers 5 语言 + 既有单测 |
| L14 config 读取与 off 交错 | PASS | deferred `loadConfig` + `/lsp off` 单测：epoch 失效，不发布 owner/active |
| L15 保留其他 active 工具 | PASS | bridge 单测 |

## 性能

A=基线 0.1.9 关闭，A-explicit=`--lsp`，B=新版关闭，C=新版 `enabled=true`；各 30 次，capture 每次清理。

| 指标 | 结果 |
|---|---|
| 启动 p95 | A 406.8ms / A-explicit 370.4ms / B 363.0ms / C 369.5ms |
| B − A p95 | −43.7ms，门禁 `max(10ms, 5%)` PASS |
| C − A-explicit p95 | −0.9ms，门禁 `max(20ms, 10%)` PASS |
| RSS 中位数 | A 206696KB / A-explicit 206744KB / B 206608KB / C 206776KB，增量 ≤ 门禁 PASS |
| C 额外子进程 | 0 |
| 工具 schema 字节 | 关闭 2 B / 开启 824 B |

## 真实工具链

5 语言 definition/hover/symbols/diagnostics 全部执行；Go/Python/Rust 全 `ok/fresh`，TypeScript/Java diagnostics 为 `partial/unverified`（与本次改动前基线一致，属既有行为）。

## 仍未覆盖

- 跨 runner 清理登记（L12）。
- 同一 Pi 进程 20 次 session 切换的专项样本。
- 磁盘配置修改热生效（设计上不支持，下一次真实 session 生效）。

独立评审记录与联合结论见 `pi-dap/docs/acceptance/configurable-activation/review-spec.md`、`review-quality.md`、`acceptance.md`。
