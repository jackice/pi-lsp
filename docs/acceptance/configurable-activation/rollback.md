# 回滚演练（pi-lsp）

日期：2026-12-02 ｜ 隔离 workspace/agentDir，不触碰用户日常配置。

## 1. Session 内紧急禁用

`/lsp off` 后工具从 active 移除，后续两次模型请求均无 `lsp` 声明或调用；进程清理走既有 `manager.dispose()`。
证据：`lifecycle/tui-off.txt`。

## 2. 配置回退

- `enabled` 改为 `false`：新 Session 首轮 `[]`（runner `enabled-false`）。
- 删除 `enabled` 字段：首轮 `[]`（runner `missing`）。
- 移除额外 `--lsp` / SDK true 后，不产生启用。

## 3. 版本回退到既有 0.1.9 构建

基线 dist 在 `enabled=true` 且无 flag 时首轮 `[]`（旧 parser 不识别该字段，不会自动启用）；显式 `--lsp` 首轮 `["lsp"]`，原能力保留。未删除任何用户配置。

## 4. 旧 parser 遇到新字段

旧版本仅将其视为未知键（不自动启用），移除字段即可恢复默认关闭。无需改配置格式或迁移。

## 5. 隔离安装前缀

`npm pack` 产物安装到独立 prefix，并以 `PI_CODING_AGENT_DIR` 隔离注册；首轮 `["lsp"]` 通过。回退顺序：先关闭配置 → 恢复旧 tarball → 恢复旧宿主（本扩展不涉及宿主改动）。
