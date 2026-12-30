# Changelog

## 0.2.6 (2026-12-30)

- Show the tool message instead of an empty rich-UI panel when `status` has no running servers or a query returns no results, and keep diagnostics freshness and warnings visible in that message.

## 0.2.5 (2026-12-30)

- Report that LSP is enabled and servers start lazily when `status` finds no running servers, and list the actions that require `file` in the tool schema so the model does not treat a missing server as a disabled tool.

## 0.2.4 (2026-12-30)

- Harden request cancellation and connection teardown: pre-cancelled requests leave no pending state, requests and notifications after connection close fail cleanly, fatal listeners are isolated, and connections reset after repeated unanswered timeouts or cancellations.
- Preserve document-store capacity when `didOpen`, `didChange`, or `didClose` notifications fail, rebuild desynced documents deterministically, and clear stale desync markers after successful close.
- Make server lifecycle cancellation-safe: reload drains active leases before stopping, idle eviction rechecks leases and generation, cancelled startups clean up reserved capacity, stop hooks isolate synchronous errors, and crashed servers release generation caches.
- Limit each language server to four concurrent queries, apply query time budgets across synchronization and requests, and keep post-edit diagnostics batches to one active inspector with batch cancellation propagation.
- Treat invalid or truncated diagnostics as incomplete rather than clean, restrict `resultId` caching to complete pull records, refetch when a push replaces the cached record, share retry deadlines, and include structured records in pagination snapshot limits.
- Exclude `E_BUSY` capacity contention from startup-failure backoff and remove stale `test:e2e` and `bench` scripts.

## 0.2.3

- Widen the optional `@jackice/pi-ui` peer to `>=0.9.1 <0.12.0`: `views/lsp` first shipped in 0.9.1, and the rich view is verified against 0.9.1, 0.10.2 and 0.11.6, so hosts no longer need a pi-lsp release per pi-ui minor.

## 0.2.2

- Accept `@jackice/pi-ui ^0.11.6` as the optional peer, so hosts that dedupe 0.11.6 no longer trip npm's peer check; the rich LSP view still loads whatever copy the host provides.

## 0.2.1

- Accept `@jackice/pi-ui ^0.10.1` to keep one UI copy in Pi installations.

## 0.2.0 (2026-12-02)

- Add user-level `enabled` boolean to `lsp.json`. When `true`, every real session start enables the
  tool without `/lsp on`; project `enabled: false`, Plan Mode, untrusted workspaces and unreclaimed
  servers still win. Activation does not start a language server.
- Fail in-flight activation when `/lsp off` or shutdown supersedes it, and expose the real
  configurable-activation acceptance matrix.

## 0.1.9

- Honor `--lsp` from argv when the extension flag value is not populated at `session_start`
  (observed in headless/print mode under a large production extension set).

## 0.1.8

- Re-check page authorization and disabled languages when serving a cursor.
- Complete LT06/LT07/LT12/LT18 variant tests: sync matrix, push/pull freshness, 10k references and
  cross-owner/disabled pages, resource saturation and queued-start cancellation.

## 0.1.7

- Link `ctx.signal` into tool cancellation and handle an already-aborted signal, so RPC/session
  aborts cancel in-flight queries instead of returning a late result.

## 0.1.6

- Re-check the orphan map after awaiting a STOPPING generation, closing the same-key restart race
  found by the fourth review.

## 0.1.5

- Lint cleanup only (no behavior change).

## 0.1.4

- Sanitize manager-level initialize errors before they reach model content.
- Preserve diagnostics warnings/freshness across paginated results.
- Reclaim dead orphan slots for unrelated keys before slot accounting.

## 0.1.3

- Surface `status`, `truncated`, cursor, and warnings in the model-facing tool text so `page` is
  usable end to end.
- Fix intermediate-page structured records, report unknown totals instead of the shown count, and
  sanitize server error text.
- Block same-key restarts while an unreclaimed process group exists, await in-flight stops on
  dispose, and check process-group liveness before re-enabling.
- Apply user/project language-disable vetoes to `reload`.

## 0.1.2

- Emit one bounded pending `details` snapshot through `onUpdate` before a query runs, so the TUI
  shows a pending card and replaces it with the final result. Cancellation yields a cancelled card.

## 0.1.1

- Rich UI now loads only `@jackice/pi-ui/views/lsp`; the viewer no longer requires the pi-ui root
  export or a physical `@earendil-works/pi-tui` copy. This avoids shadowing Pi's host modules while
  keeping the bounded text fallback.

## 0.1.0

Initial P0 implementation.

- Read-only `lsp` tool: definition, type definition, implementation, references, hover, document
  symbols, workspace symbols, diagnostics, status, reload, and bounded pagination.
- Explicit per-session enablement with `/lsp on|off|status`, `--lsp`, or an SDK option. Disabled by
  default; reload and new sessions return to disabled.
- Bounded JSON-RPC framing, cancellation, deadlines, process-group ownership, and generation-bound
  leases.
- Document synchronization for numeric and object `textDocumentSync` capabilities, UTF-16 protocol
  positions with 1-based code-point tool coordinates, and strict file-size/encoding checks.
- Push and pull diagnostics with freshness tracking; unversioned push results are `unverified`,
  never clean.
- Language adapters for Go, Python, Rust, TypeScript/JavaScript, and Java with user/project config
  separation, trust checks, and Java 21+ validation for JDT LS.
- Optional rich UI through `@jackice/pi-ui/views/lsp`, with bounded plain-text fallback.
