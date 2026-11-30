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

## Not covered live

`truncated`, `move`, `delete`, and missing-metadata hashline results are covered by unit tests in
`test/unit/mutation.test.ts`; this run covers real success, no-op, and error events end to end.
