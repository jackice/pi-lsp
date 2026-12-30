# pi-lsp 可靠性修复实施计划

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 按审阅核实结论修复协议预取消泄漏、文档同步状态不一致、reload 期间 lease 保护缺失、fatal 监听器异常隔离，并清理失效的 e2e/bench 脚本。

**Architecture:** 维持现有 protocol / core / platform / pi 分层，只做最小变更：ProtocolClient 调整资源分配顺序与监听器隔离；DocumentStore 引入“不可信需重建”标记并在失败时返回结构化错误；ServerManager 在 reload 时先排空活动 lease（有界）再停止；package.json 移除指向空目录的死脚本。

**Tech Stack:** TypeScript ESM、vscode-jsonrpc、Vitest。

## Global Constraints

- 不引入新依赖、新抽象层或通用任务调度框架。
- 代码注释使用中文；只改与任务直接相关的文件。
- 所有行为变更先写失败测试（RED），确认失败后再写最小实现（GREEN）。
- 不修改 `docs/specs/`、`docs/acceptance/` 既有记录；Windows 仍不在支持范围。
- 验收命令：`npm run typecheck`、`npm run lint`、`npm run test:unit`、`npm run test:protocol`、`npm run test:integration`。

## 文件结构规划

- `src/protocol/client.ts` — 请求预取消检查前移；`handleFatal` 逐个隔离监听器异常
- `test/protocol/client.test.ts` — 预取消无 pending 残留；fatal listener 抛错不影响后续监听器与连接释放
- `src/core/document-store.ts` — 通知失败标记不可信并在下次同步重建；通知失败返回 `E_PROTOCOL` 而非 reject；`closeLocked` 失败保留重建标记
- `src/core/query.ts` — `prepare()` 将 `E_PROTOCOL` 文档同步失败映射为 `error` 状态
- `test/unit/document-store.test.ts` — didOpen/didChange/didClose 失败后的重建与版本递增
- `src/core/server-manager.ts` — reload 先设置 draining、有界等待活动 lease 再停止；`acquire` 识别 draining 实例；新增 `reloadDrainTimeoutMs` 选项
- `test/protocol/server-manager.test.ts` — reload 等待 lease、取消、超时强制停止
- `test/integration/query.test.ts` — 查询进行中 reload 有界完成且不返回错误世代结果
- `test/fixtures/fake-lsp-server.mjs` — 仅在需要时复用既有 `FAKE_REQUEST_DELAY_MS`，不新增环境变量
- `package.json` — 删除指向空目录且必失败的 `test:e2e`、`bench` 脚本

---

### Task 1: ProtocolClient 预取消与 fatal 监听器隔离

**Goal:** 已取消信号的请求不留下 pending/timer 状态；一个 fatal 监听器抛错不阻断其余监听器与 `connection.dispose()`。

**Files:**
- Modify: `src/protocol/client.ts`
- Test: `test/protocol/client.test.ts`

**Boundaries:**
- Allowed to change: `src/protocol/client.ts`, `test/protocol/client.test.ts`
- Must not change: `src/protocol/frames.ts`, `src/core/**`

**Interfaces:**
- Consumes: `ProtocolClient.request(method, params, options)`, `ProtocolClient.onFatal(listener)`
- Produces: 无新公开接口

**Acceptance:**
- 已 abort 的 signal 调用 `request()` 立即 reject `E_CANCELLED`，`pendingRequests` 为空且不创建定时器。
- `onFatal` 注册的监听器抛错时，后续监听器仍执行，`connection.dispose()` 仍被调用。

**Stop If:**
- 需要改动 vscode-jsonrpc 行为或新增公开 API 才能测试。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/protocol/client.test.ts`
  - 新增 `does not retain pending state for an already aborted request`：abort 后 request 拒绝 `E_CANCELLED`，断言私有 `pendingRequests.size === 0`。
  - 新增 `isolates fatal listener failures and still disposes the connection`：第一个 listener 抛错，第二个仍被调用，且 `connection.dispose` 被调用。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/protocol/client.test.ts`
  - Expect: 预取消用例 `pendingRequests.size` 为 1；fatal 用例第二个 listener 未被调用。
- [ ] **Step 3: 写最小实现**
  - `request()` 在 `disposed` 检查后立即判定 `signal?.aborted`，提前返回，不创建 CancellationTokenSource、定时器与 pending 注册。
  - `handleFatal()` 中每个 listener 用 `try/catch` 包裹。
- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/protocol/client.test.ts`
  - Expect: 全部通过。

### Task 2: DocumentStore 同步失败恢复与 query 错误映射

**Goal:** 文档通知失败后本地状态不再被误判为已同步；下次同步按 didClose（容错前先要求成功）+ didOpen 重建；失败以结构化 `SyncResult` 返回。

**Files:**
- Modify: `src/core/document-store.ts`, `src/core/query.ts`
- Test: `test/unit/document-store.test.ts`

**Boundaries:**
- Allowed to change: `src/core/document-store.ts`, `src/core/query.ts`, `test/unit/document-store.test.ts`
- Must not change: `src/core/sync.ts`, `src/core/diagnostics.ts`

**Interfaces:**
- Consumes: `DocumentStore.syncSnapshot(snapshot): Promise<SyncResult>`
- Produces: `DocumentStoreError.code` 增加既有 `E_PROTOCOL` 语义：通知发送失败；`QueryService.prepare` 将其映射为 `status: "error"`（`E_BUSY` 仍为 `pending`，`E_UNSUPPORTED` 仍为 `unsupported`）。

**Acceptance:**
- `change: "none"` 下 didClose 成功、didOpen 失败后，同内容再次同步会先 didClose 再 didOpen，且返回 `ok: true`、版本递增。
- didChange 失败返回 `{ ok: false, code: "E_PROTOCOL" }` 而不是 reject；下次同步走 didClose + didOpen 全量重建。
- 首次 didOpen 失败返回 `E_PROTOCOL`；重试会先 didClose 再 didOpen。
- `close()` 时 didClose 失败不抛错，但下次同步同内容仍会重建。
- 既有 `E_BUSY` / `E_UNSUPPORTED` 行为与测试保持不变。

**Stop If:**
- 现有测试依赖 `syncSnapshot` 在通知失败时 reject。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/unit/document-store.test.ts`
  - 用可注入失败次数的 `NotifyClient` 覆盖上述 4 个场景。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/unit/document-store.test.ts`
  - Expect: 失败路径出现 reject 或错误复用/重复错误。
- [ ] **Step 3: 写最小实现**
  - `DocumentStore` 增加 `desynced: Set<string>`；通知失败时加入集合并返回 `E_PROTOCOL`；`syncLocked` 开头若该 uri 已标记则先 didClose（失败保留标记并返回错误）、丢弃旧记录、清除标记后按未打开流程 didOpen；`closeLocked` 的 didClose 失败加入标记。
  - `query.ts` 的 `prepare()` 将 `E_PROTOCOL` 映射为 `error` 状态。
- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/unit/document-store.test.ts test/integration/query.test.ts`
  - Expect: 全部通过。

### Task 3: reload 期间 lease 保护

**Goal:** `reload()` 停止实例前先阻止新 lease 并等待活动 lease 释放（有界、可取消）；超时后仍强制停止，避免无限等待。

**Files:**
- Modify: `src/core/server-manager.ts`
- Test: `test/protocol/server-manager.test.ts`, `test/integration/query.test.ts`

**Boundaries:**
- Allowed to change: `src/core/server-manager.ts`, `test/protocol/server-manager.test.ts`, `test/integration/query.test.ts`
- Must not change: `src/core/query.ts` 的 reload 调用协议、`src/platform/process.ts`

**Interfaces:**
- Consumes: `ServerManager.reload(request, signal)`
- Produces: `ManagerOptions` 新增可选 `reloadDrainTimeoutMs?: number`（默认 5000）；`Instance` 内部新增 `draining` 标记；`acquire()` 在实例 `draining` 时等待其停止后再启动。

**Acceptance:**
- 有活动 lease 时发起 reload：旧进程在 lease 释放前保持存活，reload 未完成；lease 释放后 reload 完成且 generation 递增。
- 等待期间 abort：reload 返回 `E_CANCELLED`，实例保持 READY 且可继续 acquire 同一 generation。
- lease 不释放超过 `reloadDrainTimeoutMs`：reload 强制停止旧实例并启动新 generation。
- 查询进行中 reload：查询正常完成，不返回错误世代结果。

**Stop If:**
- 需要把 `draining` 状态暴露到 `ServerView` 公开接口或改动 `ServerState` 联合类型。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/protocol/server-manager.test.ts` 新增等待、取消、超时 3 个用例；`test/integration/query.test.ts` 新增慢查询 + reload 用例（使用 `FAKE_REQUEST_DELAY_MS`）。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/protocol/server-manager.test.ts test/integration/query.test.ts`
  - Expect: 等待用例中 reload 立即完成/旧进程被杀；取消用例返回成功；集成用例查询被中断为 error。
- [ ] **Step 3: 写最小实现**
  - `Instance` 增加 `draining: boolean`；`makeLease` 前与 `acquire` 判断 `draining`；`reload` 对 READY 实例置 `draining = true`，调用 `waitForLeases`（25ms 轮询、可 abort、受 `reloadDrainTimeoutMs` 限制），取消时恢复 `draining = false` 并返回 `E_CANCELLED`，其余情况调用 `stopInstance`；`stopInstanceNow` 结束时清除 `draining`。
- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/protocol/server-manager.test.ts test/integration/query.test.ts`
  - Expect: 全部通过。

### Task 4: 清理失效的 e2e/bench 脚本

**Goal:** 移除指向空目录、必然失败的 npm 脚本，避免虚假测试入口。

**Files:**
- Modify: `package.json`
- Delete: 空目录 `test/e2e`、`test/bench`（若存在）

**Boundaries:**
- Allowed to change: `package.json`、本地空目录 `test/e2e`、`test/bench`
- Must not change: `test/unit/**`、`test/protocol/**`、`test/integration/**`

**Interfaces:**
- Consumes: 无
- Produces: 无

**Acceptance:**
- `package.json` 不再包含 `test:e2e` 与 `bench` 脚本。
- 其余测试脚本保持可用。

**Stop If:**
- 发现仓库内存在引用 `test:e2e` 或 `bench` 且要求必须存在的自动化流程。

- [ ] **Step 1: 修改 `package.json` 删除脚本**
- [ ] **Step 2: 验证**
  - Run: `npm run test:unit -- --run`（或 `npx vitest run test/unit`）
  - Expect: 通过，且脚本列表无 `test:e2e`/`bench`。

### 收口验证

- [ ] 运行 `npm run typecheck`
- [ ] 运行 `npm run lint`
- [ ] 运行 `npm run test:unit`、`npm run test:protocol`、`npm run test:integration`
- [ ] 使用 `review-handoff` 准备交接并调用 `reviewer` 做只读收口评审（可选但推荐）
