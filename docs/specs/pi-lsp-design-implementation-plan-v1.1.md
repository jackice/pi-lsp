# pi-lsp — 详细设计与实施计划 v1.1

状态：实施候选基线（G0 通过后冻结；v1.1 审阅修订版） | 日期：2026-11-30

## 0. 决策摘要与实施边界

目标：为 Pi 提供可靠、低 Token 的静态语义查询和文件变更诊断；独立安装、卸载和测试，不修改 Pi Core，不强依赖 workflow、hashline、pi-ui、DAP 或 subagent。TypeScript + Node.js，复用 vscode-jsonrpc / vscode-languageserver-protocol，锁定兼容版本。不自行实现语言服务器或索引器。不预建跨进程 daemon。与 DAP 并列而非上下游依赖。

本文是可执行工程契约，不是已通过验收的实现。源码核对已取得部分本机版本与接口证据，见 §12。G0 仍须通过可复现的运行探针与证据审查才能冻结，禁止未经验证的 API 假设进入实现。任何未通过的语言或功能不得标记为支持。

| 范围 | 决策 |
|---|---|
| P0（首版必须） | 只读语义查询、文件诊断、版本同步、生命周期、低 Token、配置发现、主 Session/独立 Worktree、macOS/Linux |
| P1（首版之后独立发布） | rename/code actions/workspace edit、项目级诊断、跨进程共享、Windows 实机支持 |
| 不做 | completion、语义高亮、自动格式化、任意 RPC、自动下载安装服务器、替代构建/测试 |

P0 语言：Go/gopls、Python/basedpyright 或 pyright、Rust/rust-analyzer、TS/JS/typescript-language-server、Java/JDT LS。Java 必须单独进行适配验证，不以其他语言通过替代。首版默认不启动任何服务器、不扫描全仓库、不注入大型 prompt。

## 1. 架构与模块契约

```mermaid
flowchart TD
  A[Pi Tool / lifecycle adapter] --> B[Query Service]
  A --> C[Mutation Observer]
  C --> D[Document Store]
  B --> D
  B --> E[Server Manager]
  D --> E
  E --> F[JSON RPC Client]
  F --> G[Language Server process]
  F --> H[Diagnostic Store]
  B --> I[Bounded Model Result]
  H --> I
  B --> J[UI metadata]
```

```text
pi-lsp/
  src/index.ts                  # extension registration; no I/O at import
  src/pi/bridge.ts              # exact verified SDK hooks, policy integration
  src/pi/renderer.ts            # own tool renderer / plain fallback
  src/ui/{adapter,lazy}.ts      # bounded details → ViewModel; optional UI load
  src/core/query.ts             # operation routing and deadlines
  src/core/server-manager.ts    # keyed lifecycle, singleflight, leases
  src/core/document-store.ts    # snapshots, versions, sync barriers
  src/core/diagnostics.ts       # freshness, baseline, delta
  src/core/positions.ts         # URI and position encoding
  src/core/result.ts            # bounded output and cursors
  src/core/result-details.ts    # V1 immutable UI snapshots
  src/core/policy.ts            # path / execution trust checks
  src/protocol/client.ts        # protocol transport and request routing
  src/platform/process.ts       # child ownership and cleanup
  src/adapters/{registry,resolve,go,python,rust,ts,java}.ts
  src/config.ts
  test/{unit,protocol,integration,e2e,bench}/
  fixtures/{go,python,rust,typescript,java}/
  docs/{configuration,troubleshooting,acceptance}.md
```

模块之间使用普通 TS 接口，不建立事件总线或 DI 框架。`ServerManager` 是进程所有者；`DocumentStore` 是文件版本所有者；`DiagnosticStore` 不得自行写文件；Pi bridge 是 SDK 唯一依赖点。所有 async 方法支持 AbortSignal；`dispose()` 幂等，拒绝新请求，释放全部本地资源。

核心契约（示意，G0 后转成真实 TS 类型）：

```ts
type ServerKey = string; // session owner + canonical workspace + adapter + config fingerprint
interface Snapshot { uri: string; text: string; hash: string; version: number; generation: number }
interface Lease { key: ServerKey; generation: number; release(): void }
interface QueryResult<T> { status: Status; data?: T; truncated?: boolean; nextCursor?: string; warnings?: string[] }
type Status = 'ok' | 'partial' | 'pending' | 'stale' | 'unsupported' | 'unavailable' | 'cancelled' | 'timeout' | 'denied' | 'error';
```

空结果与失败不同：`ok` + 空数组是有效空结果；超时、未知、未就绪不可显示为零错误。错误结构附稳定 code、简短 message、是否可重试，不把 stderr 全量回填给模型。

## 2. Pi 集成与权限

Pi 1.7.0 已提供 `defaultActive: false`、公开工具注册/激活接口、会话钩子及自有 renderer。使用可激活的 direct exposure，以 `defaultActive: false` 注册单个 `lsp` 工具。§12 区分源码已核实的接口与 G0 必须运行的行为探针。

P0 采用每 owner 独立的显式启用状态，Pi 的 `ExtensionMode` 只用于区分 tui/rpc/json/print，不作为业务角色。TUI 使用 `/lsp on|off`，CLI/以 CLI 启动的 RPC 首次 startup 使用显式扩展 flag，嵌入式 SDK 在构造扩展时显式传入启用选项，G0 验证各入口可达。开关只增删自己的工具条目；普通启动、reload 与新 owner 默认关闭。启用态不持久化到 settings 或历史会话；启动 flag 仅在启动时由用户显式传入时生效。`/lsp off` 先撤销执行资格并取消在途工作，再从 active 列表移除并释放服务器、队列和快照；每个 owner 串行处理开关转换，重复 on/off 幂等。清理期间到达的 on 等待有界回收，只有全部确认回收后才创建新运行态并重新加入工具。清理失败返回 E_CLEANUP，保持关闭，未确认回收的进程组继续占用槽位。每次启用分配新的运行标识，纳入服务器身份、游标与异步回调校验；旧运行态迟到的回调或游标不得影响新运行态。手工把 `lsp` 添加到工具名单不能单独授予执行权限。禁用时用 `prepareLoadout().hiddenDeclarations` 隐藏误列的自身声明，并在执行端拒绝；G0 验证显式名单、resume 和扩展加载顺序均不泄漏 schema，无法控制暴露的调用方式不列为支持。

本机旧 Plan Mode 以固定名单替换工具并恢复旧快照，且无公开状态接缝。P0 对检出的旧版组合采用 LSP 保持 inactive 的兼容模式，调用与启用均拒绝，其他工具正常；G0 用 `getCommands()` 验证本机 `/plan` 来源的识别覆盖 TUI/非交互路径，并测试进入、退出及直接调用，识别不可用的路径须明确组合配置，无法可靠拒绝则阻断该组合发布。其他管理 active tools 的扩展也须通过兼容配置确认所有权后才启用。未来若宿主提供公开 Tool Policy，由单一所有者管理模式和 active tools，届时验证 Coding、Plan/Reviewer 只读、Writing 关闭与 Auto 路由。该矩阵属于后续集成，P0 无 workflow 依赖，首版不宣称这些模式已集成。

每次调用和自动反馈检查当前 owner、canonical worktree、显式启用、active membership 与 `ctx.isProjectTrusted()`。page/reload 同样受检查。撤权时取消受影响工作，提交结果前复核，失效游标并释放相关服务器。工作区可信与程序来源授权独立校验。

Pi bridge 通过真实可用的工具结果事件或编辑扩展明确导出的变更回调获知成功写入的文件。仅依赖实际修改路径，不解析渲染文本。若 hashline 无稳定变更契约，关闭自动反馈，仅在查询/显式 diagnostics 时读取磁盘同步；不将其宣传为自动诊断已支持。为各已验证工具版本列出结构化来源、允许的操作和路径覆盖。hashline 0.1.2 已核实的 details V1 源码契约提供 operation、sourcePath、status 与截断标记；运行中仍以其作为有界的候选证据，成功降级为空列表也视为证据不足。观察端须区分 no-op、移动的源/目标、删除、部分提交和缺失元数据。对已知可能改动的路径重新读盘校验；变更列表不完整时仅失效相关已打开文档（无法定位则失效当前 worktree 的有限打开集合），不推断成功或追加诊断。外部 bash、git、其他进程写入采用查询前重新校验和已打开文档有限监听；文件监听是提示，不是事实来源。首次 LSP 查询前不得因普通读写偷偷启动服务器；自动诊断只针对已启动服务，或已授权会话中明确开启 warm-on-edit（默认 false）。该选项后台启动，受同一启动槽和取消规则约束，首次编辑不等待冷启动完成。

## 3. Tool API（冻结前用实际 Schema 快照验证）

工具名 `lsp`。启用时，紧凑序列化的单工具 provider 声明初始预算 2 KiB（含名称、描述、参数 schema），G0 记录 provider 包装后的实际字节并在 U04 重测。未启用时增量为 0。通用字段 action（必填枚举）、file（工作区相对路径）、line/column（1-based，Unicode code point，禁止歧义）、query、limit、cursor。动作字段条件校验，拒绝不相关参数；不允许任意 method 或命令。文件大小/行列非法立即返回 E_POSITION/E_FILE。

| action | 必填 | 结果 | 默认上限 |
|---|---|---|---|
| definition / type_definition / implementation | file,line,column | URI+range，外部位置标记 | 20 |
| references | file,line,column | 含声明的引用，去重排序 | 20 |
| hover | file,line,column | 转纯文本的类型/文档 | 2 KiB |
| document_symbols | file | 名称、kind、range、层级 | 30 |
| workspace_symbols | query, file（路由） | 符号位置/未解析标记 | 30 |
| diagnostics | file | 当前诊断、severity、source、code、freshness | 20 |
| status | 无（可选 file） | 已有服务器状态，不启动 | 10 |
| reload | file | 仅当前所有者服务器重启 | 1 |
| page | cursor | 同一有限快照的下一页 | 同原请求 |

`reload` 属于资源控制操作，在旧 Plan Mode 共存时与全部 action 一起禁用；未来只读宿主策略也禁止；普通语义查询不可写文件。`limit` 1..100，单次输出软预算 2048 tokens（无匹配 tokenizer 时 UTF-8 6 KiB 作为工程上界而非真实 Token 保证），硬字节上限 12 KiB；UTF-8 边界安全截断，保留 status、计数、截断标记。内存分页快照至多 20 个/会话、每份 1 MiB、TTL 120s；原始结果超过限额返回 partial 并说明丢弃部分无法分页，不伪造总数。cursor 是不可预测的会话内标识，绑定 owner、canonical worktree、原 action、server generation、输入文档 hash（若有）及快照的目标文件版本证据。page 重新检查原 action 的权限与相关版本，失效返回 stale，跨 owner 返回 denied。目标检查仅覆盖快照中保留且可安全读取的工作区文件，按 §6 的有界策略执行。服务器级结果同时绑定已知的索引失效 epoch；无法验证索引或目标时保留明确的不确定标记。

## 4. 配置、发现与根目录

用户配置为 `join(getAgentDir(), "lsp.json")`，Pi 1.7.0 的 `getAgentDir()` 公开支持 `PI_CODING_AGENT_DIR` 与 `--agent-dir`。单独文件保留用户与项目配置的来源边界，避免在宿主合并后的 settings 中误将项目字段当作用户授权。项目配置固定为 canonical worktree 下的 `.pi/lsp.json`，仅在已授权且启用时读取，禁止通过 symlink 指向 worktree 外。优先级为内置默认 → 允许的项目提示 → 用户显式覆盖；项目禁用是额外否决条件。项目文件只允许禁用与根标记等非执行参数，项目本地程序或自定义 argv 只能由用户文件为具体 canonical worktree 授权。分别做 schema 校验，unknown key 报错；配置错误仅禁用受影响的 LSP 功能。命令为 argv 数组、shell=false、固定可执行路径，环境仅白名单及用户明确配置，不记录密钥。

发现顺序：显式绝对路径 > 用户授权的系统 PATH 目录 > 用户授权的 Mason bin（用户配置或 XDG_DATA_HOME/nvim/mason/bin）。解析和启动时验证 canonical 程序路径、命令依赖及来源；相对 PATH、落入项目的 symlink、node_modules/.bin 和 venv 仅在显式允许项目命令且 worktree 仍可信时可用。工作区信任和命令授权分别校验，撤销授权时失效解析缓存。`docs/configuration.md` 提供用户级 Mason 授权示例，使用绝对路径的 `masonBin`，并注明无授权时跳过该来源。失败给出安装提示，禁止自动执行安装或升级。按配置指纹与 PATH 缓存，TTL 60s，reload 清除；不遍历整个 HOME。

| 语言 | 启动方式（需实机确认） | 根标记 / 注意 |
|---|---|---|
| Go | gopls serve | go.work 优先于所属 go.mod，嵌套模块明确测试 |
| Python | basedpyright-langserver --stdio 或 pyright-langserver --stdio | pyproject.toml/pyrightconfig.json；解释器路径用户配置 |
| Rust | rust-analyzer | Cargo.toml，workspace root 优先，禁用未授权 proc macro/build scripts 或拒绝启动；若 PATH 命中 rustup shim，锁定并验证实际工具链与组件可执行路径，不自动安装或更新 |
| TS/JS | typescript-language-server --stdio | tsconfig/jsconfig/package.json，使用可信 TypeScript SDK |
| Java | jdtls（安装包装器） | pom.xml/gradle settings/build；每个 server generation 专属 data dir，禁止多个实例共享索引；由锁定的 JDT LS 版本决定最低服务端 JDK，与项目 JDK 分开配置 |

L00 为五种语言在两平台记录可执行路径、发行版/版本、安装来源、运行时、启动参数与版本锁。Mason 安装的 JDT LS 1.60.0 [要求 Java 21+](https://github.com/eclipse-jdtls/eclipse.jdt.ls/blob/v1.60.0/README.md#requirements)，本机默认 `java -version` 为 Temurin 17.0.20.1，Java 探针需配置兼容 JDK 的绝对路径后运行。启动前验证实际 `java -version`，不满足时报明确错误。

JDT LS data dir 放在 `getAgentDir()/cache/pi-lsp/jdtls/`，每个 generation 原子创建独占目录，目录名使用不透明标识。启动前持有跨进程独占租约，正常退出、失败启动、reload 和 owner 替换时均先确认进程组已回收，再清理目录并释放租约。启用后首次启动 Java 时，在有界扫描中回收超过 24 小时的遗留目录。仅处理 canonical 缓存根下、符合扩展目录标记且可独占加锁的目录，还须有证据表明旧进程组已退出。单凭目录年龄、PID 记录或锁已释放均不足以证明安全删除。归属不明、仍在使用或回收失败的目录保留并在 status 标明；G0 在两平台验证锁与异常恢复语义，G2/LT19 验证隔离及回收。

root 解析：以文件向上寻找适配器标记，边界为 canonical worktree root，禁止跨越到主 checkout；无标记则仅适配器明确支持单文件时使用 session root。真实路径与 symlink 检查；文件 URI 通过 pathToFileURL/fileURLToPath；外部依赖定义可返回只读位置并标记 external，不自动打开或写入。Windows 路径、大小写和 UNC 属 P1 实机验证，不承诺首版支持。嵌套 workspace 不能用 git common dir 作为隔离键。

## 5. 生命周期与协议

状态：NEW → STARTING → INITIALIZING → READY → STOPPING → STOPPED；异常进入 FAILED，冷却后重新创建 generation。每 key singleflight 启动，等待者独立取消；全部等待者退出时允许取消启动。最大并发启动 1；每 Pi 进程最大活跃服务器组 2（可配置 1..5），启动中至回收完成前都占位；满时仅回收无 lease 的 LRU，回收成功后再分配新槽，否则 E_BUSY。reload、驱逐和 dispose 共用同一状态转换，禁止同 key 在旧 generation 尚未回收时并行重启。每 owner 生命周期独立；同一会话同一根复用，跨进程不共享。宿主对并行 worker 数与 LSP 启用数量另行限流，不能宣称本地上限约束全部 subagent。

握手：spawn → 建立 stdio JSON-RPC reader/writer（stdout 只协议，stderr 有界 drain）→ initialize（rootUri/workspaceFolders/client capabilities/UTF-16）→ 收到 capabilities → initialized → 支持的配置通知。initialize 之前不得发文档请求。仅宣告实际实现的客户端能力；支持 workspace/configuration（按 scope 返回白名单配置）、workspace/workspaceFolders、window/logMessage、必要进度，拒绝 workspace/applyEdit 与未支持的服务端请求（标准错误，不能悬挂）。动态注册默认不宣告，若收到未支持请求明确拒绝。处理能力与 server 返回真实情况，unsupported 不降级为成功。

传输上限在交给 JSON-RPC 解析器前实施：默认头部 8 KiB、单帧 8 MiB、每 server 接收入队最多 64 帧且合计 16 MiB（含正在解析的帧）。限制服务端请求/通知速率，默认每 server 10 秒最多 1000 条；消费滞后时暂停读取并设有限停顿期限。缺失、重复或非法 Content-Length、帧超限、队列或速率超限触发协议错误，关闭该 generation，以明确 E_PROTOCOL 失败所有 pending 并释放资源。G0 验证依赖库字节入口，L02 验证碎片头、超限在解析前拒绝及通知洪泛。诊断缓存每 server 默认最多 64 URI / 4 MiB，单 URI 最多 200 条或 64 KiB；裁剪标记 partial，禁止从截断集合推断零诊断或完整增量。

每个请求使用 cancellation token / AbortSignal 桥接，截止时发 `$/cancelRequest`（尽力），删除 pending、忽略迟到响应；并发查询上限 4/server，文档变更与查询之间有同步屏障。READY 服务的普通查询总预算 10s、工作区查询 30s，包含查询排队、同步及返回校验。冷查询另有启动预算，默认 30s，Java 默认 120s，包含启动队列与握手；READY 后才开始查询预算，故完整冷调用上限为两者之和。每位等待者独立计时，共享启动另受自身启动期限约束。上述计时由本扩展负责。若工具调用 signal 或 ctx.signal 存在则链接其取消，缺失时仍执行本扩展 deadline 和 owner 取消。G0 验证 Esc/ctx.abort() 与非交互调用有、无 signal 两条路径；SDK 1.7.0 未提供通用工具超时设置。超时不自动重复有副作用操作。连续失败指数退避 1/2/4s，60s 冷却后允许显式重试。idle 5min（无 lease），检查 30s；最大启动失败不无限重试。

shutdown：拒绝新请求 → 取消 pending → 对实际发送过 didOpen 且仍打开的文档发送 didClose（尽力）→ shutdown 请求（2s）→ exit 通知 → 等待 1s → SIGTERM → 2s 后 SIGKILL（仅本扩展拥有的进程组）。macOS/Linux 使用每 generation 独立进程组。首选验证 `spawn(detached: true)` 加进程组信号的最小方案。进程仍存活且为组长时可使用其活跃 handle 验证所有权；组长已退出时，单纯检查 PGID 存在或成员存活无法证明仍属于原 generation。若无可验证的持续组身份且测试有后代残留，则在该适配器通过门禁前引入持有组身份的轻量监督进程，或使用已验证可回收的直接启动方式。控制与 generation 绑定，禁止按陈旧 PID/PGID 发送信号；组身份无法证实时关闭本地资源并记录 cleanup_failed，回收门禁阻断。CI 在两平台验证包装器先退出、后代持有管道、忽略 SIGTERM 和退出竞态。跨组脱离的启动方式必须由适配器另行证明可回收，否则该启动方式不通过验收。处理 spawn error、exit、close、EPIPE 和未处理 rejection。宿主 SIGKILL 无法保证清理，验收只保证正常退出/可捕获中断；故障排查列出残留进程，不自动杀未知进程。

每次 `session_shutdown`（quit、reload、new、resume、fork）都先终止旧 owner，再有界 dispose 服务器、lease、pending、监听器、版本账本、诊断、游标和快照。后续 `session_start` 分配新 owner，从空运行态、默认关闭开始，历史 details 仅供回放。旧 owner 的迟到回调不得落到新 owner。

## 6. 文档同步与坐标

每 server generation 独立维护有界的跟踪 URI 集合，分别记录当前跟踪标识、已提交的同步版本以及是否实际发送 didOpen；UTF-8 解码严格，拒绝二进制/超 2 MiB 文档。查询前读磁盘快照（stat/read/stat，变化重试最多 2 次），计算 hash；同内容不重复发送。按能力归一化同步：数字式 Full/Incremental 走对应旧式同步（含 open/close），数字式 None 或能力缺省时不发送同步通知。对象式分别读取 openClose、change、save，缺省为关闭；G0 用锁定 SDK 与真实服务器验证映射。full 发送全文，incremental 基于旧文本发送合法全范围 replacement。change=none 时仅在 openClose 有效时重开；无法证明磁盘读取语义的文件变更返回 unsupported。didSave 仅在 save 启用且收到真实保存证据时发送，includeText 依能力。

每个 (generation, URI) 首次版本为 1，didOpen/didChange 一律取严格递增的版本。关闭、LRU 驱逐、删除与重建保留版本高水位，结束旧跟踪并失效该 URI 的诊断、pull resultId 与在途结果。无 openClose 能力时只结束客户端跟踪，不发送 didClose；再次跟踪分配新标识。高水位表默认上限 4096 URI，满时在无 lease 时重启 generation 以回收账本，否则对新 URI 返回 E_BUSY；同 generation 内禁止丢弃高水位再复用版本。针对同一 URI 串行提交同步和请求，发送前捕获文档版本、快照与同步 epoch；结果提交时复核。文档同步通知顺序确定，await transport write 不等于服务器索引完成。每 server 文档上限 64 或 32 MiB，LRU close；正在使用的不回收。

对外 1-based code point column 转协议 0-based UTF-16 code units；只协商 UTF-16，默认 UTF-16，其他 encoding 若未实现拒绝该 server；位置超出行、落在非法代理对、CRLF 边界报错。Location/LocationLink 统一映射，targetSelectionRange 优先。输入文件和有可验证版本证据的目标，使用对应文本转换到 1-based code point。其他目标保留 0-based UTF-16 原始坐标并标明编码与未验证状态；外部位置仅返回有界路径与坐标，不读盘取预览。异步查询返回前复核 generation、授权、输入 hash/版本及已捕获的目标版本。工作区目标快照仅在 canonical 授权范围内取得，默认每次返回或分页最多检查 100 个路径、累计读盘 8 MiB，超限项按未验证显示。对请求发出后才知道的目标，首次读盘的 hash 仅用于后续变更检测。目标或输入变化返回 stale，禁止输出仍可用于编辑的旧坐标。

监听：已打开文件可用有限 watcher，500ms debounce；失败以查询前读盘为准。workspace/didChangeWatchedFiles 仅在真实支持的配置/注册下使用，首版不宣告全量 watcher；依赖文件变更导致索引不确定时标记并允许 reload，构建仍权威。不得宣称所有跨文件诊断实时一致。

## 7. 诊断可信度与增量反馈

按 (server key,generation,URI,version/hash) 存储，来源不可混用。优先支持 `textDocument/diagnostic`（advertised provider 时），缓存 resultId 绑定 server key、generation、URI、诊断 provider identifier 与完整结果；unchanged 仅在 previousResultId 对应完整缓存且请求发出/完成时的同步版本未变化时复用，否则在原 deadline 内最多重拉一次且省略 previousResultId。首版不宣告 relatedDocument/refresh 支持；收到关联报告不纳入当前文档结果。push `publishDiagnostics` 只接收来自当前运行态与 generation、处于当前跟踪集合中的 URI，包含 openClose=false 且实际未发送 didOpen 的 URI。仅当 version 与该 URI 当前已提交、可归属的同步版本完全一致时标记 fresh。丢弃旧版本和已停止跟踪 URI 的结果；未来版本记录异常。缺少可信版本关联（包括无 version、纯磁盘跟踪或重跟踪后无法归属）最多标记 unverified，且不得覆盖当前 fresh 结果或作为零错误或验收证据。首版可显示该结果但不自动闭环。每个文档变更先标记 pending，不沿用旧 clean；超时返回 pending/stale。索引仍可能延迟，fresh 只表示匹配同步版本，不代表项目完整正确。

自动反馈：只在显式启用且授权的会话、成功编辑、已有 server 时启用。按 owner/worktree 串行登记并去重，并发 hook 共享首次到达起固定 300ms 收集窗口和同一绝对 deadline；任何等待均在登记临界区外。每 owner 同时最多一批在处理和一批在收集，超出仅标记待同步。每批最多向首个可安全扩展的工具结果附加一次汇总，其余结果保持原样。文件已经落盘，首个 hook 的工具结果进入上下文最多推迟 1s；无异步用户消息。批量上限 10 文件；超出提示显式查询。优先新增 error/warning，baseline 未建立时显示 current 而不是 new；delta 用 source/code/message/范围的 multiset 保守比较，位置移动可能被视作新增并说明。同步前保留同 generation、同 URI 的最近一份完整可信结果作为编辑前基线，可跨版本比较。合并多次编辑时保留该批最早的基线并只比较最终已验证版本；超时或未验证结果不覆盖基线。generation 切换、文档关闭、证据缺失或任何一侧被裁剪时仅展示 current，收到完整可信结果后再建立基线。替换原工具 content 时必须保留原 structuredContent（如有），不修改 details、usage 或 isError；无法安全追加时保持原结果。300ms 去抖、排队、同步和诊断共用自首个待处理 tool result 到达起的 1s 绝对期限。到期即提交原结果或有界 pending 提示，稍后得到的诊断仅更新缓存，不回写已提交结果。模型结果附加内容同时满足最多 10 条且不超过 2 KiB。自动反馈仅追加文本，原工具 details 保持不变。不做自动修复循环，不阻断正常 edit 成功结果，不把 LSP 结果当 build/test gate。

## 8. 安全、性能与可观测性

语言服务器可能执行项目配置、编译器、宏或插件；信任检查不能被路径发现绕过，限制环境与工作目录；这不是 OS sandbox。输出是非可信数据，不当作指令；清理 ANSI/control chars，避免把完整 env、文件内容、密钥写日志。用户配置可关闭诊断附加和特定语言。工具日志仅 action、duration、status、root hash、输出 bytes、server generation、PID 所有权；默认无源码/表达式内容，debug opt-in 本地日志设 TTL。模型输出实际 Token 由宿主 usage 可用时采集，否则标记 unavailable，不能用字符数冒充。

性能目标（非实测）：inactive 时额外 server/process=0，网络=0，模型 schema=0，初始化 p95 增量≤50ms、RSS 增量≤10 MiB；warm query 客户端转发开销 p95≤30ms（不含 server），自动诊断附加等待≤1s，output 硬上限遵守率 100%，100 次启动/销毁无本扩展拥有的存活进程和 pending 泄漏。Java/Rust 冷启动单独记录，不设脱离真实机器的绝对速度承诺。基线用相同机器、Pi 版本、模型、repo、环境，至少 30 次 warm / 10 次 cold；记录中位、p95、峰值 RSS（含子进程）、输出 bytes、成功率。


### UI-ADR-001：仓库所有权与依赖（v1.1 新增，规范性）

依据本地 `pi-ui` develop 分支（package 0.9.0）与 `pi-tool-ui` main 分支（package 1.2.3）：前者是纯展示库，后者通过 `registerToolRenderer` 接管 edit/hashline/bash/write/read，且固定依赖 pi-ui 0.9.0。版本为本次源码观察值，不代表本机或 npm 最新版本。G0 记录实际 commit SHA、安装包版本与宿主 SDK 版本。

| 仓库 | 所有权 | 禁止事项 |
|---|---|---|
| pi-ui | 通用组件与本扩展的纯 View/ViewModel；主题、ANSI 安全、布局、预览 | 不 import coding-agent 或工具 runtime；不解析原始协议；不注册工具、不执行 I/O、timer、权限判断 |
| 本扩展 | 工具注册、协议、业务状态、授权、结果裁剪、版本化 details、adapter、renderer glue | 不依赖 pi-tool-ui；不把 runtime 放进 View；不覆盖其他工具 renderer |
| pi-tool-ui | 保持现有五种工具渲染接管与迁移行为 | 不新增 lsp/debug renderer、resolver 白名单或专属 toolUi 配置 |
| workflow / subagent | 现有 Tool Policy、角色授权、生命周期协调 | 不管理协议状态或 UI；不要求安装 pi-tool-ui |

依赖方向为本扩展 → pi-ui（可选展示依赖），pi-tool-ui → pi-ui；没有扩展间横向依赖。默认文本路径完整可用。富 UI 是本计划交付并验收的功能，但用户运行时可关闭或不安装可选 UI 包；不能因为 fallback 可用而跳过富 UI 验收。首版不建 renderer framework，不迁移现有五种工具，不改 Pi Core。新增 pi-ui API 为向后兼容的增量导出；保留根导出及现有子路径，版本由 registry/commit 实查后冻结，禁止假设已发布版本号。

### UI 数据、加载与回放契约

1. Runtime → 有界业务结果 → 分别生成 `result.content`（完整可用的模型文本）和 `result.details`（纯 JSON、版本化展示快照）→ 本扩展 adapter → pi-ui ViewModel。禁止 renderer 修改 content、details、工具 schema、权限或执行结果；原始协议对象、进程句柄、Socket、闭包、循环对象不得进入 details。UI 状态不反向触发模型请求或工具调用。
2. 新 details V1 envelope：`{kind, version:1, action, status, elapsedMs?, snapshot, truncation?}`；status 使用本扩展真实结果状态枚举；snapshot 为对应 action 的判别联合，未知 action/version/畸形字段走安全纯文本回退，不解析历史展示文本来猜测数据。只记录已批准的有限数据；不附全量原始响应。details 独立硬上限 12 KiB（序列化 UTF-8，含 envelope），单条消息 ≤1 KiB、单快照 ≤100 条记录、最大结构深度 8；先按单条和结构深度裁剪，再限制记录数，然后按序列化 UTF-8 实际大小从尾部移除记录/可选字段，直至满足主导的 12 KiB 总限额。始终预留 envelope、状态和明确截断标记，禁止仅裁视觉。首版仅在已验证 View 所用 details 与模型链路隔离的宿主组合开启富 UI。隔离未知或失败的组合停用 details，并保持有界文本 fallback。若该组合属于首版承诺的富 UI 目标，则按 §11 阻断或批准缩减范围。实际 SDK serializer、RPC/export、上下文压缩链路均纳入探针，禁止宣称未经验证的零 Token。
3. UI 默认 `auto`（仅 TUI 且兼容包存在时使用），配置 `ui: "auto" | "text"` 归本扩展；不读取 toolUi 配置。通过实际 SDK 公共 API 在自有 registerTool 定义中提供 renderer；G0 验证签名、renderShell/call/result slot、历史回放与 headless 行为。若 SDK 无法提供自有 renderer，先文本模式，富 UI gate 阻断，需用户批准降级；不私改 SDK 或将职责转嫁给 pi-tool-ui。
4. 优先复用 Panel、ToolCard、TreeList、CodeBlock、OutputBlock、StatusLine；View 实现 `render(width)`、`setProps`、`setTheme`、`invalidate`，同步无 I/O。所有行宽 ≤ width（包括 0/1/2），清洗 ANSI/OSC/DCS/CSI/bidi/控制字符，颜色只通过可信主题生成。默认折叠最多 12 逻辑行/24 视觉行；expanded 最多 200 视觉行并明确省略数（未知时标 unknown）；不凭 UI 补造源码或数据。展开仅展示已有快照，取下一页须显式调用已有工具，不在 render 内取数据。
5. 仅真实 TUI 渲染路径加载对应 pi-ui 子路径；先在 G0 验证 Node/ESM、可选依赖解析及同步 renderer 的合法延迟加载方式（例如经探针验证的 createRequire 或 TUI 生命周期预加载），禁止同步等待动态 import 或在 render 中进行磁盘读取。模块加载失败缓存为本 session fallback，reload 后才重试；不反复抛错。headless/RPC 无 View 实例、无 UI 依赖初始化。测试 npm 缺包、版本不兼容和发布 tarball，禁止仅依赖 monorepo symlink 成功。
6. 每 tool call 的 renderer context.state（若 G0 确认）以私有 Symbol 保存有界 View 缓存，按快照 revision/partial/expanded/theme/config 失效，宽度由 View 自身处理；不能只按可变对象引用判断。无可靠 state API 则无缓存纯渲染。call/result 信息只显示一次（优先结果卡片，call 显示最小必要参数），保留执行中、取消、错误和无结果提示；历史卡片仅使用当时的不可变快照，不读取当前 runtime。实时状态如需展示，独立可选 HUD，首版不做。
7. UI 加载或 render 异常由边界捕获并回退有界、净化的文本组件（包括延迟调用 render 时抛错）；禁止 fallback 改变工具结果或吞掉真实业务错误。UI 错误日志按原因限频，不记录源码/变量/密钥。历史无 details、未知版本、恢复 session 或缺包都可正常读取 content。
8. UI 安全与存储：UI 不得绕过授权获取比模型路径更多的敏感数据；默认不记录全量环境、表达式或完整变量，源码/诊断/变量预览按既有授权及裁剪策略；details 可能进入持久化 transcript，明确告知，不能承诺完全脱敏。恢复历史不得复用 live handles 或连接服务。UI 与协议生命周期无关，卸载/关闭 UI 不影响核心工具。

### UI 验收门禁（与原协议门禁共同生效）

| ID | 测试 | PASS 条件 |
|---|---|---|
| U01 | G0 实际 SDK 探针、锁版本、pi-ui export/package 与 pi-tool-ui resolver | 自有工具 renderer 无冲突；验证 call/result slot、context、headless、可选依赖加载；记录 SHA、版本和证据 |
| U02 | pi-ui 单测、Gallery、snapshot、宽度 0/1/2/20/40/80/120/240、CJK/emoji/ANSI 恶意输入 | 无溢出、控制序列注入；纯同步渲染；真实状态和截断可见 |
| U03 | 有/无 pi-ui、旧版缺导出、错误 details、renderer 抛错、历史恢复 | 均有文本回退，模型 content/工具状态不变；无新增执行或错误授权 |
| U04 | TUI/RPC/SDK/headless，捕获真实 provider payload 及 transcript、压缩前后 | UI on/off 的 schema/content/授权一致；记录实际 schema 字节并验证 §3 预算；支持的富 UI 组合验证 details 与模型链路隔离；其他组合按约定停用 details；JSON 字节上限全通过 |
| U05 | partial→final、error/cancel、resize、主题变更、expanded、历史快照 | 无重复路径/正文、无陈旧缓存、无隐式 tool call；真实 PTY 证据 |
| U06 | 1000 历史卡片、1000 次更新、正常及恶意最大快照 | 无无界缓存/监听器；1000 次重复渲染不持有 runtime，释放引用后 heap 可回收；记录 GC 后 heap 与 RSS |
| U07 | 关闭/开启 UI、20 次冷启动配对、1000 次预览 warm render（80/120 列） | 未使用对应 View 加载=0；headless 实例=0；普通预览 p95 目标≤2ms（不含加载/协议）；原总启动/RSS 门禁仍有效 |
| U08 | clean pack/install，同时安装 G0 冻结的 pi-tool-ui 与宿主组合，升级/卸载/回滚 | 五种既有工具展示与执行回归通过；新工具可独立启用，不修改 toolUi 配置；记录 `npm ls`、peer 解析、实际运行的宿主版本；现有 pi-tool-ui 1.2.3 与 Pi 1.7.0 为待验组合，精确 peer 不匹配，禁止用强制安装代替兼容证据；记录物理 pi-ui 副本数及内存影响 |

U06 初始判据：同一批卡片重复 10 轮，丢弃历史 fixture/缓存引用后执行受控 GC，末三轮 retained heap 不持续单调增长且较首个稳定轮增量≤5 MiB；报告原始数据，不能把 RSS 未立即归还 OS 等同泄漏。U07 为目标而非实测；不达标修复或明确审批，不自行改阈值。UI 不新增模型请求，自动反馈沿用原有预算。若将来增加实时 HUD，刷新合并上限初始 10Hz，另立验收，不属于本次交付。

跨仓库顺序：G0 冻结业务快照与 ViewModel/依赖兼容矩阵 → 本扩展核心文本结果 → pi-ui 新 View、单测/Gallery/benchmark、独立 reviewer、兼容 release/pack → 本扩展 adapter/renderer 集成 → PTY/headless/provider/历史回放 → 全栈回归 → 发布。pi-ui 可用 tarball 先行集成，不要求提前发布；最终 release manifest 固定可获取的包版本和 hash。pi-tool-ui 无生产代码改动，仅作为兼容测试对象；若已有缺陷影响验收，单独立项、审批，不扩大本计划。共享 pi-ui 变更先 LSP 后 DAP；DAP 不依赖 LSP 安装或发布。全栈同时启用测试在两者完成后补做，单扩展发布不必等待另一扩展；未执行组合不能声称组合通过。

参考源码：
- https://github.com/jackice/pi-ui/blob/develop/docs/tool-ui-contract.md
- https://github.com/jackice/pi-ui/blob/develop/src/components/tool-card.ts
- https://github.com/jackice/pi-ui/blob/develop/src/views/read.ts
- https://github.com/jackice/pi-tool-ui/blob/main/src/integration/resolver.ts
- https://github.com/jackice/pi-tool-ui/blob/main/src/renderers/read.ts
- https://github.com/jackice/pi-tool-ui/blob/main/src/integration/pi-ui-lazy.ts

### LSP 专属 View 契约与验收

pi-ui 新增 `src/views/lsp.ts`，根导出与 `@jackice/pi-ui/views/lsp` 子路径导出 `LspView`、`LspViewModel`、`LspViewProps`。模型为纯展示判别联合：公共 title/action/toolStatus、serverLabel?、elapsedMs?、notice?、truncation?；变体 locations（definition/type_definition/implementation/references，path/line/column/external）、hover（净化文本）、symbols（name/kind/location/depth）、diagnostics（path/line/column/severity/code/message/freshness）、server-status（label/state）、message（reload/error/unsupported）。page 保留原查询 kind；不可识别时 message fallback。内部协议 URI/LocationLink/encoding 不进入 View，由本扩展 adapter 转换；坐标不可转换时展示原始编码标记，不伪造行列。`kind: "pi-lsp"` details V1 快照包含真实 Status、对应 action、诊断 freshness 和有限条目，映射 ToolStatus 时 pending→pending，ok→success，partial/stale/unsupported/unavailable/timeout 等保留醒目标记，不显示 clean；明确 error/denied→error。只有真实 fresh 且空结果才可显示该文档零诊断，不代表构建通过。

专项验收 LU01：五种语言真实结果与 mock 各变体（含 external、unicode、空结果、未知总数、分页、pending/stale/unverified），卡片与 content 语义一致；LU02：自动诊断仅通过已验证 tool result 事件添加原规定的有限文本，不接管 edit/hashline renderer、不覆盖其 details 或 structuredContent。若既有卡片只渲染 details，模型可见追加文本，卡片可通过显式 diagnostics 查询查看对应结果；验证这项展示差异。无稳定接缝时禁用自动反馈并标明限制；LU03：worktree 切换、server reload 后历史卡片保持原快照，UI 不启动服务器。U01 与 LU02 接缝在 G0 核验。U01–U07、LU01–LU03 纳入 G3，U08 纳入 G4。

## 9. 实施任务与依赖（每项须提交测试与证据）

| ID | 依赖 | 实施内容 | 完成判据 |
|---|---|---|---|
| L00 | 无 | SDK/现有扩展探针、许可证与依赖版本、实际 API 和路径 ADR | G0 报告及可复现脚本；不支持项明确 fallback 或阻断 |
| L01 | L00 | package（Pi SDK 为 peer + 锁定 dev，不随扩展捆绑；pi-ui 为 optional peer + 锁定测试依赖，用 peerDependenciesMeta 标记可选；协议库为运行时依赖）、TS strict、lint、测试、CI、schema 与 config | clean install/build/typecheck/test；无 import side effects |
| L02 | L01 | process owner、JSON-RPC client、cancel、server request handlers | mock server 碎片/并发/超时/崩溃测试通过 |
| L03 | L02 | registry、root、trust、manager、generation/lease | 单 key singleflight、worktree 隔离、退出回收 |
| L04 | L03 | document store、URI/position、sync | CRLF/emoji/修改/删除/外部写入测试通过 |
| L05 | L04 | query actions、capability、bounded result/cursor | 全部 P0 action mock 合约通过 |
| L06 | L05 | push/pull diagnostics、freshness/delta | 乱序/无 version/unchanged/timeout 不假 clean |
| L07 | L06 | Pi bridge、/lsp on/off、CLI/SDK 显式启动、owner 回收、mutation observer、文本输出 | LT01/LT02/LT19；关闭与 reload 语义，失败 edit 保留原结果 |
| L07a | L05,L06 | pi-ui LspView、子路径导出、测试与兼容包 | U02、LU01 mock 部分；独立 review、可安装 tarball |
| L07b | L07,L07a | 本扩展 details/adapter/renderer/延迟加载与回退 | U03–U07、LU02–LU03；真实 PTY/provider 证据 |
| L08 | L07b | 五种语言 fixtures 与适配器验证 | G2 每语言实测证据与 LU01 真实语言部分，Java 独占 data dir 与清理 |
| L09 | L08 | 资源、并发、故障注入、Token A/B | G3 指标报告、无阻断缺陷 |
| L10 | L09 | 独立 reviewer、发布包、安装卸载、文档 | G4、U08，最终发布候选包 clean install/uninstall、兼容性与回滚演练 |

可并行：L02 的协议测试和 L03 的 registry fixture 设计、L04 坐标测试和 L05 renderer 数据格式；共享核心文件单 owner。独立 Reviewer 在每个 gate 检查 spec 与质量；修复后复测，不以 Reviewer 文字代替实测。

## 10. 验收矩阵（必须保存命令、退出码、日志摘要、commit、版本）

| ID | 操作 / 注入 | 预期 |
|---|---|---|
| LT01 | 普通对话、默认禁用与关闭后并捕获实际 provider payload | 无 lsp schema/prompt，无 server |
| LT02 | TUI on/off、清理中快速 off→on、reload 回默认关闭、CLI/SDK/RPC 显式启用、旧 Plan Mode 共存，直接调用 reload/page | 仅改自己条目，兼容模式禁止启用，先撤权再回收；清理成功后才重新启用，失败保持关闭，旧游标与迟到诊断隔离；未来宿主角色矩阵另行验收 |
| LT03 | 两个并发查询同 key | 启动一次，响应关联正确 |
| LT04 | 两个 worktree 同相对路径不同源码 | 不串用 server/doc/diagnostic/cursor |
| LT05 | 中文、emoji、CRLF、空行、非法位置 | 定义与引用准确，非法输入明确拒绝 |
| LT06 | 数字/对象同步能力（含 openClose=false）、重复 hash、LRU 关闭、删除后重建 | 合法通知顺序与跨关闭单调版本，无需 didOpen 即可建立有界跟踪，无陈旧 clean |
| LT07 | push 旧/未来/无 version、重开后迟到的空诊断、未发 didOpen 的文件收到无版本 push、pull unchanged、连续编辑与超时恢复 | fresh/stale/unverified 与 baseline 正确；未发 didOpen 的跟踪文件可显示 unverified，停止跟踪后丢弃通知，未知不等于 clean |
| LT08 | timeout、abort、late response、server exit、stderr flood、超大/碎片帧与通知洪泛 | 解析和入队有界，pending 与 lease 清理，迟到响应忽略 |
| LT09 | unsupported capability、服务端 applyEdit、恶意配置 | 明确拒绝，无文件修改或未知命令执行 |
| LT10 | 缺 server、启动失败、配置错误 | fallback 提示；原生工具继续工作 |
| LT11 | hashline no-op/移动/删除/部分提交/缺元数据、同批并行 hook、跨批超时、外部 bash 写入 | 已知路径同步，原结构化结果和错误状态保留，未知变更仅失效，附加等待 ≤1s |
| LT12 | 10k references、超大 hover、cursor 过期、第二页目标改写或撤权 | 上限、截断/分页说明、目标 stale；无跨 owner 访问 |
| LT13 | 五种语言各 fixture 查 definition/references/hover/symbol/diagnostic | 返回可核对位置；故意类型错误能观察；修复后有可信清除或明确不确定 |
| LT14 | 异常退出、包装器先退出和后代滞留、reload、100 次生命周期 | 进程组回收，旧 generation 无效 |
| LT15 | clean install/uninstall、Pi 原生工具回归 | 无 Core 修改、卸载后正常 |
| LT16 | TS/Rust 多模块重构、Java reviewer、简单 hello A/B | 同等任务质量，提交测量、schema 字节与质量结果；节省率仅作观察 |
| LT17 | 不可信项目、symlink 逃逸、外部定义 | 不执行恶意项目命令，不写外部文件 |
| LT18 | 资源满/并行启动/取消排队 | E_BUSY 或正确回收，不杀有 lease 服务 |
| LT19 | 同进程连续 /new 3 次；resume、fork、reload；Java 目录回收与遗留扫描 | 每次回收旧 owner 服务器、lease、pending 和快照；新 owner 初始关闭，历史仅回放；Java 退出后清理目录，活动或归属不明的目录保留 |

真实语言测试不得用 mock 替代；不支持的可选 method 记录 capability 并正确返回 unsupported。LT13 基础方法为首版必需，若某服务器不能提供，冻结前必须明确降级范围并获批准，不隐性放宽。诊断无版本的服务器可按设计显示 unverified，必须用独立 build/test 证明修复，不能声称 versioned freshness。

## 11. 发布门禁、A/B 和回滚

G0：真实 SDK/扩展接缝、依赖许可证、平台及配置确认，形成版本矩阵。G1：mock/protocol/unit 全通过。G2：真实服务器五语言 × 声明支持平台（macOS arm64、Linux x64），至少各一次冷调用、修改、查询、诊断、退出，以及 LU01 真实语言部分。Java 同时验证独占目录及退出后回收。G3：LT01–LT19、U01–U07、LU01–LU03、故障和资源验收，独立 reviewer 无 blocker/high。LT15 在 G3 使用候选 tarball。G4：用最终候选包复跑 LT15 并通过 U08，完成打包、安装、卸载、配置迁移/回滚及最终签字。命令约定 `npm ci`, `npm run typecheck`, `npm run lint`, `npm run test:unit`, `npm run test:protocol`, `npm run test:integration`, `npm run test:e2e`, `npm run bench`, `npm pack --dry-run`；L01 实际实现这些脚本；缺失不得标记通过。CI 不可通过静默 skip 获得 release pass，缺工具使用明确 NOT_RUN。L07a 对应 U01 的包契约、U02 与 LU01 mock；L07b 对应 U03–U07 与 LU02–LU03。LT16 的测量报告是必需证据，Token 节省率不作为通过阈值。

门禁状态与证据：PASS 须同时具备命令、退出码、版本/提交、平台、脱敏结果和验收条目。NOT_RUN 只表示未执行。必需条目失败、NOT_RUN 或缺证据时门禁为 BLOCKED。仅显式批准的范围变化记为 APPROVED_DEGRADED，记录批准人、日期、受影响组合、用户可见限制及仍须通过的用例。自动诊断降级只适用于缺稳定变更接缝的组合，须实测显式诊断和结果保全。无版本诊断按 unverified 是预期行为，可通过 LT13 的对应分支，须用独立 build/test 证实修复。承诺的富 UI 组合无法安全提供 details 时门禁阻断，缩减富 UI 支持矩阵须获批准。工作区隔离、授权、错误 clean、资源无界及进程泄漏不得以降级通过。

L00 在实施仓库确定配套证据路径 `docs/acceptance/`，以 gate/test ID 记录报告和可复现脚本，原始日志可用带 hash 的 CI artifact。冻结前将计划纳入共享版本控制或在实施仓库的报告中保存带 SHA-256 的快照及可获取位置；当前 dotfiles 的本地 Git 排除规则忽略 `/docs`，不能只引用本机路径。

A/B：固定模型/provider、prompt、repo commit、同样验收测试；A 原生工具，B 加 LSP；至少 5 个任务×3 次配对，顺序交替，独立 session，记录冷/热缓存、总输入/输出/cached/reasoning（可用时）、wall time、成功率、tool calls、峰值 RSS。无 usage 证据不推断成本；不为获得节省率降低任务质量。目标：默认关闭与显式关闭的 schema 增量 0；复杂任务相同质量时 Token 有改善才宣称收益；无改善先调整 schema/输出/策略，不阻断正确性发布但注明风险。

回滚：disable 自己工具→dispose server→卸载 package，保留用户配置；无数据库迁移、无项目文件写入。发现串工作区、错误 clean、孤儿进程、权限绕过、模型结果无界任一为 release blocker。性能预算失败记录偏差，修复或用户明确批准才发布。

## 12. 参考与未决验证

- Pi SDK 扩展类型：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts
- Pi 扩展加载：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/loader.ts
- OMP LSP：https://github.com/can1357/oh-my-pi/blob/main/docs/tools/lsp.md
- LSP 3.17：https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/
- Push diagnostics：https://github.com/microsoft/language-server-protocol/blob/gh-pages/_specifications/lsp/3.17/language/publishDiagnostics.md
- Pull diagnostics：https://github.com/microsoft/language-server-protocol/blob/gh-pages/_specifications/lsp/3.17/language/pullDiagnostics.md
- 协议库：https://github.com/microsoft/vscode-languageserver-node
- OpenCode、Neovim 配置生态（实施时对照，本文未逐行审计）：https://github.com/anomalyco/opencode ; https://github.com/neovim/nvim-lspconfig ; https://github.com/mason-org/mason.nvim

本机源码观察：macOS arm64，Pi 1.7.0、hashline 0.1.2。pi-ui develop `f11647c0cd12b7e0f9ff6c322bfc2255d9f556d4` 为 0.9.0；本机顶层安装为 0.5.0，pi-tool-ui 安装树内为 0.9.0。pi-tool-ui main `047f29ef7c53feb4e042d68711f3caca42095cca` 与本机安装均为 1.2.3，声明 Pi 1.6.0 精确 peer。上述为源码与包清单观察，兼容结论以探针为准。

G0 静态证据可直接签署：Pi 1.7.0 的工具注册、默认 inactive、renderer、RPC 导出、trust、`getAgentDir()`、取消及会话钩子类型，`tool_result` 的字段合并规则，hashline 0.1.2 details V1 结构，旧 Plan Mode 快照行为，pi-ui 组件/视图/子路径及 pi-tool-ui 的白名单与 createRequire 先例。记录声明/实现位置和版本即可。

G0 必须运行的探针：实际工具暴露、命令状态与旧 Plan Mode 隔离，SDK/RPC 直接调用、取消与 owner 替换，真实 provider 的 schema/details/usage 及 TUI/无 UI 加载，hashline 正常和退化事件的结果保全，协议字节入口、进程组回收、锁定服务器矩阵及 JDT LS 的 JDK、启动和索引目录独占/回收。L00 使用隔离探针，生产代码从 L01 开始。所有运行结论以证据为准。
