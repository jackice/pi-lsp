# RPC abort — host limitation

Attempted with a slow fake LSP server (8–15 s definition delay) and `RpcClient.abort()` triggered as
soon as `tool_execution_start` arrived.

Observed:

- `abort()` resolved only after the tool/turn completed; the lsp card ended with the success result.
- With a 15 s delay the prompt did not produce a tool start before the 20 s probe window, leaving
  `isStreaming: true`.

Root cause is host-side RPC command serialization: the abort command is processed after the running
agent turn, so it cannot interrupt an in-flight RPC tool call. TUI Escape cancellation does work and
is evidenced in `U/pty-rich-ui.md`.

`0.1.7` still links `ctx.signal` and handles an already-aborted signal; the unit bridge regression
test proves an aborted host context cancels the lsp query. RPC mid-tool abort remains **NOT PASS**
as a host limitation.
