# Real hashline event acceptance

Environment: Pi 1.7.0, `@jackice/pi-lsp@0.1.2`, `@jackice/hashline@0.1.2`, real gopls through
`masonBin`, Go fixture with a type error introduced by the edit, model `gpt-6-luna`, JSON mode.

The prompt required a real `lsp` definition first (so a server was READY), then `read`, then the
real `hashline` tool. No mock tool results were used.

## Normal update

`hashline-normal.jsonl`, successful event:

- `details.version = 1`, `status = "success"`, one file `{operation: "update", status: "success"}`.
- The tool result text is appended with
  `LSP diagnostics (fresh): main.go: current 1 error (baseline not established)`.
- The `details` object is still present with the same version/files after the mutation handler ran;
  the handler only returned `content`, so Pi preserved `details`.
- The file on disk contains `var value int = "bad"` and gopls reports the type error.

## Degraded/error event

Same run, first malformed patch attempt (`hashline-error.jsonl`):

- `isError: true`, `details.version = 1`, `status = "error"`, no files.
- The original error text is unchanged; no `LSP diagnostics` text is appended.

## No-op event

`hashline-noop.jsonl`:

- `isError: false`, `details.files[0].operation = "noop"`.
- No `LSP diagnostics` text is appended, and the original “无变化” result is preserved.

## Move

`hashline-move.jsonl`: `details.files[0] = {path: "moved.go", sourcePath: "main.go",
operation: "move", status: "success"}`. The moved target receives fresh diagnostics; `main.go`
and `moved.go` are both considered by the observer.

## Delete

`hashline-delete.jsonl`: `details.files[0] = {path: "victim.go", operation: "delete",
status: "success"}`. The file is gone; no diagnostics are appended and the original result is
preserved.

## Truncated

`hashline-truncated.jsonl` was produced by a real `read` + real `hashline` call through
`ctx.executeTool` with a 700-line replacement patch:

- `details.version = 1`, `status = "success"`, `details.truncated = true`,
  `files[0].truncated = true`.
- No `LSP diagnostics` text is appended.
- The original truncated diff body is preserved.

Missing-metadata hashline results remain unit-covered only.
