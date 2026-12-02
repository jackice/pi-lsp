# 可配置启用基线（pi-lsp）

日期：2026-12-02

## 源码基线

| 项目 | 值 |
|---|---|
| 仓库 | `jackice/pi-lsp` |
| 分支 | `main` |
| commit | `e5c4cf1a809fe2071e13ee4a8e9aa383bb9c301e` |
| 包版本 | 0.1.9 |
| 工作树 | 干净 |

## 运行环境

| 项目 | 值 |
|---|---|
| OS | macOS 25.6.0 (darwin), arm64 |
| Node | v25.9.0 |
| npm | 11.15.0 |
| Pi | 1.7.0 |

## 基线测试

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run test:unit` | 14 files / 116 tests passed |

`test/e2e` 与 `test/bench` 当前为空，`npm run test:e2e` 退出 1，`npm run bench` 指向缺失文件（既有状态，未在本次变更）。

## 现有行为要点

- `UserConfig` 无 `enabled`；`ProjectConfig.enabled=false` 作为项目否决。
- 工具 `lsp` 为 direct exposure、`defaultActive=false`，owner 未启用时 `prepareLoadout` 隐藏声明。
- `session_start` 仅在 SDK `options.enabled === true` 或 startup 时 `--lsp`/flag 下启用；不读用户配置文件决定启用。
- 启用仅创建 owner/manager，不启动语言服务器。
