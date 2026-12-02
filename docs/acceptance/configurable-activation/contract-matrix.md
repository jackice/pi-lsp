# 可配置启用验收矩阵（pi-lsp，阶段性）

日期：2026-12-02 ｜ 状态：**部分验收，未发布**

证据：unit 测试、真实 Pi 1.7.0 faux provider 首轮探针（隔离 workspace/agentDir）。

## 测试命令结果

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | PASS |
| `npm run lint` | PASS |
| `npm run test:unit` | PASS 124 tests |
| `npm run test:protocol` | PASS 24 tests |
| `npm run test:integration` | PASS 16 tests |
| `npm run build` | PASS |
| 真实 Pi 首轮 `enabled=true/false/missing` | PASS：仅 true 首轮声明 `["lsp"]` |
| 真实 Pi `enabled=true` + 项目 `enabled=false` | PASS：首轮 `[]` |
| 真实 Pi `enabled=false` + `--lsp` | PASS：首轮 `["lsp"]` |

真实探针参数：`--no-extensions -e test/pi/fake-provider.mjs -e dist/index.js --provider faux --model faux-1 --approve --no-builtin-tools -p 'run lsp status'`，`PI_CODING_AGENT_DIR` 指向临时目录。

## 矩阵

| ID | 结果 | 证据 |
|---|---|---|
| C01 无配置 | PASS | 真实 Pi `missing` 探针 |
| C02 空对象 | PASS | `parseUserConfig` 缺省 enabled 测试 |
| C03 `enabled=false` | PASS | 真实 Pi `false` 探针；手动 on 单测 |
| C04 `enabled=true` | PASS | 真实 Pi `true` 探针 |
| C05 非法 enabled 类型 | PASS | `config.test.ts` 字符串用例 |
| C06 无效 JSON/非对象根 | PASS | `parseUserConfig` + `loadUserConfig` 单测 |
| C07 flag/SDK 与用户 false | PASS | 单测 + 真实 `--lsp` 探针 |
| C08 非默认 agentDir | PARTIAL | 单测使用显式 `agentDir`；CLI/环境变量覆盖 NOT_RUN |
| C09 LSP/DAP 独立 | NOT_RUN | 联合 runner 未实现 |
| C10 运行中改配置 | NOT_RUN | — |
| C11 true 后手动 off | PASS | bridge 单测 |
| C12 false 后手动 on/off | PASS | bridge 单测 |
| C13 new/reload | PARTIAL | `reason=new` 自动启用单测；resume/fork 真实入口 NOT_RUN |
| C14 `/reload`/扩展移除 | NOT_RUN | — |
| C15 20 Session 循环 | NOT_RUN | — |
| C16 旧格式配置 | PASS | 既有 unit/protocol/integration 回归 |
| L01 项目否决 | PASS | 单测 + 真实探针 |
| L02 无请求不读项目配置 | NOT_RUN | 需读取计数探针 |
| L03 空目录/缺 server | PARTIAL | 自动启用后无服务进程；缺 server 诊断 NOT_RUN |
| L04 Plan Mode | PASS | bridge 单测 |
| L05 untrusted/项目程序授权 | PARTIAL | 既有 execute/trust 检查回归通过；自动启用路径专项 NOT_RUN |
| L06 status 不启动 server | PASS | 真实 Pi status 探针无 server 进程 |
| L07 首次查询才启动 | NOT_RUN | 真实工具链 |
| L08 并发首次调用 | NOT_RUN | 既有 manager 测试未覆盖本次组合 |
| L09 `warmOnEdit=false` | PASS | 既有单测保持 |
| L10 `warmOnEdit=true` | NOT_RUN | — |
| L11 查询中 off/shutdown | PASS | 既有取消/清理单测 |
| L12 回收失败跨 runner | NOT_RUN | 计划中的跨实例登记尚未实现 |
| L13 maxServers/Java/idle | PASS | 既有单测回归 |
| L14 config 读取与 off 交错 | PARTIAL | epoch 守卫已实现；专项竞态测试 NOT_RUN |
| L15 保留其他 active 工具 | PASS | bridge 单测合并行为 |

## 未完成项

- 跨 runner 清理登记、配置读取边界硬化（1 MiB、特殊文件）未实现。
- 真实语言工具链、TUI/RPC、serializer、性能与回滚证据未采集。
- 独立 reviewer 未执行。
