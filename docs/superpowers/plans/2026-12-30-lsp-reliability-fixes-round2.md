# pi-lsp 第二轮可靠性修复实施计划

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复第二轮审阅确认的 4 项 P1 与 3 项 P2 可靠性问题，并补充对应回归测试。

**Architecture:** 维持现有分层，最小改动：ProtocolClient 拦截关闭后发送并清理同步异常、增加未响应超时计数；DocumentStore 改为全局操作队列并修正容量/淘汰；ServerManager 修正空闲回收复核、启动取消传播与 E_BUSY 退避分类。

**Tech Stack:** TypeScript ESM、vscode-jsonrpc、Vitest。

## Global Constraints

- 不引入新依赖、不复用第三方库私有状态、不重构协议层。
- 代码注释中文；只改与任务直接相关的文件。
- 每个行为变更先写失败测试（RED），确认失败后再写最小实现（GREEN）。
- 验收命令：`npm run typecheck`、`npm run lint`、`npm run build`、`npm run test:unit`、`npm run test:protocol`、`npm run test:integration`。

## 文件结构规划

- `src/protocol/client.ts` — 关闭/释放后入口拦截；底层同步抛错统一清理；未响应超时计数与受控重置
- `src/core/document-store.ts` — 全局串行操作队列；已有文档增长容量检查；淘汰失败停止并标记重建
- `src/core/server-manager.ts` — `evictIdle` 逐实例复核；`startServer` 取消检查与预留容量清理；`isRetryableStartFailure` 排除 `E_BUSY`
- `test/protocol/client.test.ts` — 关闭后请求/通知、同步抛错清理、连续超时重置
- `test/unit/document-store.test.ts` — 并发打开、增长超限、并发淘汰、didClose 失败停止淘汰
- `test/protocol/server-manager.test.ts` — 空闲回收竞态、启动取消、E_BUSY 后立即重试

---

### Task 1: P1-01 关闭连接后的请求与通知清理

**Goal:** `closed` 或底层连接异常时，`request()`/`notify()` 不残留 pending/timer，不产生 unhandled rejection。

**Files:**
- Modify: `src/protocol/client.ts`
- Test: `test/protocol/client.test.ts`

**Boundaries:**
- Allowed: `src/protocol/client.ts`, `test/protocol/client.test.ts`
- Must not change: `src/core/**`, `src/protocol/frames.ts`

**Acceptance:**
- fatal/close 后调用 `request`/`notify` 分别 reject `E_PROTOCOL`。
- 底层连接被直接释放后调用 `request`/`notify` 得到 rejected `E_SERVER`，`pendingRequests` 为空、无残留 timer、推进时间无 unhandled rejection。

- [ ] **Step 1: 写失败测试**（`closed` 后请求/通知、底层同步抛错清理）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/protocol/client.test.ts`
- [ ] **Step 3: 实现** 入口检查 `closed`；`sendRequest`/`sendNotification` 用 `try/catch` 走统一清理并转 `ProtocolError`
- [ ] **Step 4: 验证通过**

### Task 2: P1-02 + P2-03 DocumentStore 全局串行与容量修复

**Goal:** 共享容量状态不再被并发破坏；已有文档增长也受 `maxBytes` 约束；淘汰失败不继续误淘汰；移除按 URI 的永不回收队列。

**Files:**
- Modify: `src/core/document-store.ts`
- Test: `test/unit/document-store.test.ts`

**Boundaries:**
- Allowed: `src/core/document-store.ts`, `test/unit/document-store.test.ts`
- Must not change: `src/core/query.ts`, `src/core/sync.ts`

**Acceptance:**
- 并发打开超过 `maxDocuments` 时最终保留数量不超限。
- 已有文档增长超过 `maxBytes` 返回 `E_BUSY` 且保留旧内容；可淘汰其他空闲文档时成功。
- 并发淘汰同一个 victim 后 `totalBytes` 非负且与跟踪文档一致。
- 淘汰中 `didClose` 失败返回 `E_PROTOCOL` 并停止本轮继续淘汰，victim 标记 `desynced`。
- 无按 URI 的永久 `queues` Map。

- [ ] **Step 1: 写失败测试**（并发打开、增长超限、并发淘汰、didClose 失败停止）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/unit/document-store.test.ts`
- [ ] **Step 3: 实现** 全局 `chain` 队列；`ensureCapacity(incomingBytes, replacingBytes, addsDocument, excludeUri)`；`closeLocked(uri, strict)` 返回失败并标记；`closeAll` 单队列任务
- [ ] **Step 4: 验证通过**

### Task 3: P1-03 空闲回收逐实例复核

**Goal:** 空闲回收不得停止在回收过程中被新查询租用的 Server。

**Files:**
- Modify: `src/core/server-manager.ts`
- Test: `test/protocol/server-manager.test.ts`

**Boundaries:**
- Allowed: `src/core/server-manager.ts`, `test/protocol/server-manager.test.ts`
- Must not change: `src/core/query.ts`

**Acceptance:**
- 停止 A 期间被 acquire 的 B，在回收继续后仍 READY 且 `isAlive()` 为 true。

- [ ] **Step 1: 写失败测试**（A 的 `beforeStop` 延迟，期间 acquire B，回收完成后 B 仍存活）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/protocol/server-manager.test.ts -t "idle server"`
- [ ] **Step 3: 实现** 循环内每次停止前重新校验实例身份、`READY`、`!draining`、`leaseCount === 0`、空闲时间
- [ ] **Step 4: 验证通过**

### Task 4: P1-04 启动阶段取消传播

**Goal:** 取消的 acquire 不会留下后台 READY 实例，也不泄漏 `reserved`。

**Files:**
- Modify: `src/core/server-manager.ts`
- Test: `test/protocol/server-manager.test.ts`

**Boundaries:**
- Allowed: `src/core/server-manager.ts`, `test/protocol/server-manager.test.ts`
- Must not change: `src/core/query.ts`

**Acceptance:**
- 在淘汰旧实例期间取消 acquire：返回 `E_CANCELLED`，等待后 `status()` 为空。
- `reserveSlot` 移入 `try` 并用标志控制 `reserved` 回收，避免未预留时误减。

- [ ] **Step 1: 写失败测试**（旧实例 `beforeStop` 延迟期间 abort，最终无后台实例）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/protocol/server-manager.test.ts -t "cancelled during"`
- [ ] **Step 3: 实现** `slotReserved` 标志；`reserveSlot` 后、`resolveServer` 后、`canonicalize` 后、Java 准备后、`initialize` 前、READY 发布前检查 `isAborted(signal)`；abort controller 监听在 spawn 前建立并处理已 aborted
- [ ] **Step 4: 验证通过**

### Task 5: P2-01 排除 E_BUSY 启动失败退避

**Goal:** 容量不足不计入失败退避，释放容量后立即重试可成功。

**Files:**
- Modify: `src/core/server-manager.ts`
- Test: `test/protocol/server-manager.test.ts`

**Boundaries:**
- Allowed: `src/core/server-manager.ts`, `test/protocol/server-manager.test.ts`

**Acceptance:**
- `maxActive: 1`、A 持有 lease 时请求 B 返回 `E_BUSY`；释放 A 后立即请求 B 成功。

- [ ] **Step 1: 写失败测试**
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现** `isRetryableStartFailure` 排除 `E_BUSY`
- [ ] **Step 4: 验证通过**

### Task 6: P2-02 连续未响应超时后的受控恢复

**Goal:** 底层请求超时后若服务端不返回响应，累计到阈值时主动重置连接，由 ServerManager 重启实例。

**Files:**
- Modify: `src/protocol/client.ts`
- Test: `test/protocol/client.test.ts`

**Boundaries:**
- Allowed: `src/protocol/client.ts`, `test/protocol/client.test.ts`
- Must not change: `src/core/server-manager.ts`（复用现有 `onFatal` 清理路径）

**Acceptance:**
- 连续 `MAX_UNANSWERED_TIMEOUTS`（8）个请求超时且底层未返回后，`onFatal` 收到 `E_PROTOCOL`，新请求返回 `E_PROTOCOL`，pending 清空。
- 单次超时不触发重置。
- 底层请求最终返回时从计数中移除；连接关闭/释放时清空计数。

- [ ] **Step 1: 写失败测试**（fake timers 下 8 次超时触发 fatal；单次超时不触发）
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现** `unansweredTimeouts` 集合、超时标记、settle 时移除、达到阈值调用 `handleFatal`，连接关闭/释放清空
- [ ] **Step 4: 验证通过**

### 收口验证

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm run build`
- [ ] `npm run test:unit`、`npm run test:protocol`、`npm run test:integration`
- [ ] 准备 `review-handoff` 并调用 `reviewer` 只读复核（推荐）
