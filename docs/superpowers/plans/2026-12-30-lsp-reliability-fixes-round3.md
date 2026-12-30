# pi-lsp 第三轮可靠性修复实施计划

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复第三轮审阅确认的 1 项 P1（文档同步失败后容量被提前释放）与 1 项 P2（主动取消的未响应请求未纳入连接恢复计数），并补充回归测试。

**Architecture:** 维持现有分层，最小改动：DocumentStore 在 `didClose`/`didOpen` 未确认时保留本地容量占用并复用 `desynced` 重建；ProtocolClient 将未响应计数语义扩展到发送后的主动取消。

**Tech Stack:** TypeScript ESM、vscode-jsonrpc、Vitest。

## Global Constraints

- 不引入新依赖、不重构协议层、不新增公开接口。
- 代码注释中文；只改与任务直接相关的文件。
- 每个行为变更先写失败测试（RED），确认失败后再写最小实现（GREEN）。
- 验收命令：`npm run typecheck`、`npm run lint`、`npm run build`、`npm run test:unit`、`npm run test:protocol`、`npm run test:integration`。

## 文件结构规划

- `src/core/document-store.ts` — 关闭失败保留记录；未确认 `didOpen` 写入预留记录；淘汰先重试关闭
- `src/protocol/client.ts` — 超时与发送后主动取消统一计入未响应计数
- `test/unit/document-store.test.ts` — didClose 持续失败不释放容量、didOpen 失败预留、恢复路径
- `test/protocol/client.test.ts` — 主动取消累计触发连接重置、发送前取消不计数

---

### Task 1: P1-01 不确定文档状态的容量保留与恢复

**Goal:** `didClose` 失败或 `didOpen` 未确认时，本地容量不被提前释放，后续同步不会突破远端文档数量限制。

**Files:**
- Modify: `src/core/document-store.ts`
- Test: `test/unit/document-store.test.ts`

**Boundaries:**
- Allowed: `src/core/document-store.ts`, `test/unit/document-store.test.ts`
- Must not change: `src/core/query.ts`, `src/protocol/client.ts`

**Acceptance:**
- `didClose` 持续失败时，淘汰返回 `E_PROTOCOL`，victim 保留在本地记录中，后续重试不会发送新的 `didOpen`。
- `didClose` 后恢复成功时，淘汰继续并打开新文档。
- 首次 `didOpen` 失败后写入占位记录计入容量；后续其他 URI 淘汰该占位时先尝试 `didClose`，成功才释放并打开新文档。
- 既有重建、close 重开、并发容量测试保持通过；`stops evicting when didClose fails during capacity eviction` 的中间态断言更新为新语义。

- [ ] **Step 1: 写失败测试**（didClose 持续失败保留容量、didOpen 失败预留、恢复路径；更新既有断言）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/unit/document-store.test.ts`
- [ ] **Step 3: 实现** `closeLocked` 失败保留记录返回错误；`didOpen` 失败调用 `store()` 写入预留记录；`ensureCapacity` 依赖 `closeLocked` 失败即停止
- [ ] **Step 4: 验证通过**

### Task 2: P2-01 主动取消纳入未响应恢复计数

**Goal:** 已发送后主动取消且服务端始终不应答的请求计入未响应计数，累计到阈值后触发连接重置。

**Files:**
- Modify: `src/protocol/client.ts`
- Test: `test/protocol/client.test.ts`

**Boundaries:**
- Allowed: `src/protocol/client.ts`, `test/protocol/client.test.ts`
- Must not change: `src/core/**`

**Acceptance:**
- 连续 8 次发送后主动取消且无响应触发 `onFatal`（`E_PROTOCOL`），新请求返回 `E_PROTOCOL`。
- 发送前预取消的请求不计数。
- 底层响应到达时移除标记（覆盖迟到响应路径）。
- 单次超时/取消不触发重置。

- [ ] **Step 1: 写失败测试**（8 次主动取消触发 fatal、预取消不计数）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/protocol/client.test.ts`
- [ ] **Step 3: 实现** `fail()` 对 `E_TIMEOUT` 与 `E_CANCELLED` 计入未响应集合；常量与消息语义通用化
- [ ] **Step 4: 验证通过**

### 收口验证

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm run build`
- [ ] `npm run test:unit`、`npm run test:protocol`、`npm run test:integration`
