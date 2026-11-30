# RPC mode — direct tool and owner replacement

`scripts/acceptance/rpc.mjs`, Pi 1.7.0 RPC mode, `@jackice/pi-lsp@0.1.5`, real gopls, model
`gpt-6-luna`. The CLI entry was passed explicitly to `RpcClient`; no TUI was involved.

`rpc.json` steps:

| Step | Result |
|---|---|
| initial prompt | `lsp` tool executed, agent settled, assistant `DONE` |
| `newSession()` #1 | `cancelled: false` |
| `/lsp on` #1 | prompt disposition `handled` (command, no agent run) |
| status after new #1 | `lsp` tool executed, settled |
| `newSession()` #2 | `cancelled: false` |
| `/lsp on` #2 | handled |
| status after new #2 | `lsp` tool executed, settled |

This verifies the RPC transport reaches the extension and that each new owner starts disabled and is
explicitly re-enabled. `abort()` during an in-flight LSP request was not exercised here; the TUI
cancellation evidence covers the same client cancellation path.
