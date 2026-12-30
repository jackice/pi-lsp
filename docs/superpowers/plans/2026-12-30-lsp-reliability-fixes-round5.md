# pi-lsp 第五轮可靠性修复实施计划

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复第五轮审阅确认的 2 项 P1（MutationBatcher 等待期限与实际执行生命周期分离、诊断 resultId 缓存契约）与 2 项 P2（Pull 重试共享 deadline、stop hook 同步异常隔离），并补充回归测试。

**Architecture:** 维持现有分层，最小改动：MutationBatcher 分离 waiter deadline 与 active inspector 生命周期并通过 Bridge 传播批次 AbortSignal；DiagnosticStore 收紧 resultId 复用/缓存条件与重试 deadline；ServerManager 完整隔离停止钩子异常。

**Tech Stack:** TypeScript ESM、vscode-jsonrpc、Vitest。

## Global Constraints

- 不引入新依赖、不重构诊断/批处理架构。
- 代码注释中文；只改与任务直接相关的文件。
- 每个行为变更先写失败测试（RED），确认失败后再写最小实现（GREEN）。
- 验收命令：`npm run typecheck`、`npm run lint`、`npm run build`、`npm run test:unit`、`npm run test:protocol`、`npm run test:integration`。

## 文件结构规划

- `src/pi/mutation.ts` — 批次独立 deadline、active 仅在 inspector 实际结束后释放、deadline 触发 abort
- `src/pi/bridge.ts` — 批次 signal 传入 `inspect`，合并 owner signal；取消后不更新基线
- `src/core/diagnostics.ts` — 收紧 `canReuse`、仅完整记录缓存 resultId、acceptPush 清除 resultId、pull 重试共享绝对 deadline
- `src/core/server-manager.ts` — `runStopHooks` 同步异常隔离
- 对应测试文件补充回归测试

---

### Task 1: P1-01 MutationBatcher 与 Bridge 取消传播

**Goal:** 等待期限与实际 inspector 生命周期分离；deadline 到期立即释放等待者并取消当前批次；active 仅在 inspector 实际结束后释放；Bridge 将批次 signal 合并传给 QueryService。

**Files:** Modify `src/pi/mutation.ts`, `src/pi/bridge.ts`; Test `test/unit/mutation.test.ts`, `test/unit/bridge.test.ts`

**Acceptance:**
- deadline 到期：等待者立即 resolve `undefined`，传入 inspector 的 signal 被 abort；inspector 未结束时不再启动第二个 inspector。
- 等待中的待收集批次遵守自身绝对 deadline，即使 active 被卡住也按时 resolve。
- dispose 取消 active 并 resolve 等待者。
- Bridge 的 inspector 使用合并后的 batch/owner signal，批次取消后不更新诊断基线。

- [ ] **Step 1: 写失败测试**（deadline 后不重叠、等待批次截止、signal abort）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/unit/mutation.test.ts`
- [ ] **Step 3: 实现** MutationBatcher 生命周期拆分 + Bridge 信号传递
- [ ] **Step 4: 验证通过**

### Task 2: P1-02 诊断 resultId 缓存契约

**Goal:** 仅完整可信的 pull 结果可缓存并复用 resultId；非法/截断/push 覆盖/版本不匹配均禁止复用。

**Files:** Modify `src/core/diagnostics.ts`; Test `test/unit/diagnostics.test.ts`

**Acceptance:**
- 非法或截断的 pull 结果不缓存 resultId，下一次请求不发送 `previousResultId`。
- Push 覆盖记录后清空 resultId，后续 pull 不复用旧结果。
- 完整可信 pull 结果仍可复用 unchanged。

- [ ] **Step 1: 写失败测试**
- [ ] **Step 2: 运行确认失败** `npx vitest run test/unit/diagnostics.test.ts`
- [ ] **Step 3: 实现** 收紧 `canReuse`；`commitPull` 仅完整缓存 resultId；`acceptPush` 清除 resultId
- [ ] **Step 4: 验证通过**

### Task 3: P2-01 Pull 重试共享绝对 deadline

**Goal:** 首次请求与 unchanged 重试共享同一时间预算，剩余时间不足直接返回 timeout。

**Files:** Modify `src/core/diagnostics.ts`; Test `test/unit/diagnostics.test.ts`

**Acceptance:**
- 第一次请求消耗时间后，重试 `timeoutMs` 为剩余值。
- 预算耗尽时不再发送重试请求，返回 timeout。

- [ ] **Step 1: 写失败测试**（使用注入 `now` 与记录 options 的 fake client）
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现** `pull()` 计算 deadline，`requestPull()` 每次计算剩余时间
- [ ] **Step 4: 验证通过**

### Task 4: P2-02 stop hook 同步异常隔离

**Goal:** 停止钩子同步抛错不阻断后续钩子与进程回收。

**Files:** Modify `src/core/server-manager.ts`; Test `test/protocol/server-manager.test.ts`

**Acceptance:**
- 同步抛错 hook 后，后续 hook 仍执行，进程被终止，`status()` 为空。

- [ ] **Step 1: 写失败测试**
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现** `Promise.resolve().then(() => hook()).catch(() => undefined)`
- [ ] **Step 4: 验证通过**

### 收口验证

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm run build`
- [ ] `npm run test:unit`、`npm run test:protocol`、`npm run test:integration`
