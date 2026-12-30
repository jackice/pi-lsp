# pi-lsp 第四轮可靠性修复实施计划

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复第四轮审阅确认的 3 项 P1（文档字节预留与 desynced 清理、诊断不可信空结果、并发与批处理约束）和 2 项 P2（崩溃缓存清理、分页快照预算），并补充回归测试。

**Architecture:** 维持现有分层，最小改动：DocumentStore 统一失败预留规则；DiagnosticStore/QueryService 传播截断与非法条目语义；QueryService 增加每 Server 4 并发与总预算，MutationBatcher 单活跃批次；ServerManager 崩溃清理触发缓存释放并校验 generation；SnapshotPager 计入 records/binding。

**Tech Stack:** TypeScript ESM、vscode-jsonrpc、Vitest。

## Global Constraints

- 不引入新依赖、不重构协议层；不新增公开 API（除已有模块内的行为调整）。
- 代码注释中文；只改与任务直接相关的文件。
- 每个行为变更先写失败测试（RED），确认失败后再写最小实现（GREEN）。
- 验收命令：`npm run typecheck`、`npm run lint`、`npm run build`、`npm run test:unit`、`npm run test:protocol`、`npm run test:integration`。

## 文件结构规划

- `src/core/document-store.ts` — didChange 失败按 max(旧, 新) 预留；close/重建成功清除 desynced
- `src/core/diagnostics.ts` — 记录非法诊断条数；保留裁剪/非法计数
- `src/core/query.ts` — 诊断 incomplete 状态/truncated 传播；每 Server 查询并发 4、总预算覆盖同步与请求；page 传播 truncated
- `src/core/result.ts` — SnapshotPager 预算包含 binding/items/records
- `src/core/result-details.ts` — 诊断 details 截断传播（若需）
- `src/pi/mutation.ts` — 单活跃 inspector + 单收集批次；dispose 取消 active
- `src/core/server-manager.ts` — 崩溃清理执行停止钩子（与正常关闭一致的缓存清理）
- 对应测试文件补充回归测试

---

### Task 1: P1-01 didChange 容量预留与 desynced 清理

**Goal:** didChange 失败后按新旧最大字节保留容量；关闭/重建成功后清除 `desynced`，消除重复 `didClose`。

**Files:** Modify `src/core/document-store.ts`; Test `test/unit/document-store.test.ts`

**Acceptance:**
- 失败 didChange 后按 `max(旧字节, 新字节)` 保留预留，后续其他 URI 不会突破 `maxBytes`。
- 成功 `didClose` 淘汰/关闭后清除 `desynced`，重新打开同 URI 不再多发 `didClose`。
- 既有容量/重建测试保持通过。

- [ ] **Step 1: 写失败测试**（didChange 新增长超预算、desynced 淘汰后重开）
- [ ] **Step 2: 运行确认失败** `npx vitest run test/unit/document-store.test.ts`
- [ ] **Step 3: 实现** `reserveBytes()`；didChange 失败按最大值预留；`closeLocked` 成功与打开成功清除 `desynced`
- [ ] **Step 4: 验证通过**

### Task 2: P1-02 诊断非法/截断语义

**Goal:** 非法或裁剪后的诊断结果不再显示为可信零诊断，且不更新完整基线。

**Files:** Modify `src/core/diagnostics.ts`, `src/core/query.ts`, `src/core/result.ts`；Test `test/unit/diagnostics.test.ts`, `test/integration/query.test.ts`, `test/unit/result-details.test.ts`

**Acceptance:**
- `DiagnosticRecord` 记录非法条目数量（`invalid`），`acceptPush`/`pull` 均计数。
- QueryService 对 `truncated` 或 `invalid > 0`：`status` 为 `partial`、`truncated: true`、warning 明确原因、空结果 content 明确不完整；`details.truncation` 随之生成。
- 完整合法空诊断集合仍返回 `status: ok`、`freshness: fresh`、无截断。
- 分页 cursor annotation 传播 truncated，page 保留。

- [ ] **Step 1: 写失败测试**（DiagnosticStore 非法计数、QueryService 非法/超大裁剪诊断响应、details 截断）
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 验证通过**

### Task 3: P1-03 查询并发上限、总预算与批处理约束

**Goal:** 每 Server 最多 4 个并发查询；查询总预算覆盖排队/同步/请求；MutationBatcher 最多一批处理 + 一批收集，dispose 取消。

**Files:** Modify `src/core/query.ts`, `src/core/document-store.ts`（sync notify 超时透传），`src/pi/mutation.ts`；Test `test/integration/query.test.ts`, `test/unit/mutation.test.ts`

**Acceptance:**
- 同一 server key 第 5 个并发查询返回 `pending` + `E_BUSY`（retryable），其余继续；完成后可再次执行。
- 查询各阶段共享总 deadline（普通 10s / 工作区 30s），`prepare` 的同步与请求使用剩余预算。
- MutationBatcher 任意时刻最多 1 个 inspector 在运行；后续路径合并到唯一待收集批次；dispose 触发 abort 并 resolve 等待方。

- [ ] **Step 1: 写失败测试**（5 并发查询、MutationBatcher 单活跃与 dispose）
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 验证通过**

### Task 4: P2-01 崩溃后缓存清理与 generation 校验

**Goal:** 语言服务器崩溃/fatal 后释放对应 generation 的 DocumentStore/DiagnosticStore 缓存；迟到回调不误删新 generation。

**Files:** Modify `src/core/server-manager.ts`, `src/core/query.ts`；Test `test/integration/query.test.ts`

**Acceptance:**
- 正常查询后触发 server 崩溃，等待回收后 `QueryService.stores` 为空。
- 缓存清理检查 `this.stores.get(key) === stores`，不让旧 generation 回调删除新实例缓存。

- [ ] **Step 1: 写失败测试**（崩溃后 stores 清理）
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现**（统一停止钩子执行；QueryService 删除校验对象身份）
- [ ] **Step 4: 验证通过**

### Task 5: P2-02 分页快照完整预算

**Goal:** `SnapshotPager` 1 MiB 预算包含 `binding`、`items` 与 `records`。

**Files:** Modify `src/core/result.ts`；Test `test/unit/result.test.ts`

**Acceptance:**
- 小型 items 配超大 records 返回 `too_large`，不创建游标。
- 既有分页测试保持通过。

- [ ] **Step 1: 写失败测试**
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现** 序列化字节统计改为完整快照内容
- [ ] **Step 4: 验证通过**

### 收口验证

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm run build`
- [ ] `npm run test:unit`、`npm run test:protocol`、`npm run test:integration`
