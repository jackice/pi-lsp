# Troubleshooting

## `/lsp on` says "incompatible Plan Mode detected"

The local Plan Mode extension replaces the active tool set with a fixed allowlist and has no public
state seam. `pi-lsp` refuses to enable in that combination so it cannot leak into or break a
read-only mode. Disable or remove Plan Mode, then reload.

## "language server not found"

Install the server or point `servers.<language>.command` at it. Mason users can set:

```json
{ "masonBin": "/absolute/path/to/.local/share/nvim/mason/bin" }
```

The extension never installs, downloads, or upgrades servers.

## Java fails with "requires Java 21+"

Set `servers.java.javaHome` to a JDK 21+ home. The project JDK may remain older; only the JDT LS
process needs the newer runtime.

```json
{ "servers": { "java": { "javaHome": "/opt/homebrew/opt/openjdk" } } }
```

## Diagnostics say "unverified" or "no result received yet"

This is intentional. Push diagnostics without a matching document version cannot be proven fresh,
and an empty list means "no result received", not "clean". Use the project's build/test command for
authoritative results. Servers with pull diagnostics (for example rust-analyzer) report `fresh`.

## "cursor is stale"

Pagination cursors are bound to the owner, worktree, action, server generation, and input file hash.
They expire after 120 seconds and are invalidated by reload, editing the file, or a new owner. Run
the query again.

## "maximum active language servers reached"

`maxServers` (default 2) limits concurrent servers. Unused idle servers are stopped after five
minutes. Increase the limit only when memory allows; the extension never kills a server with an
active request.

## Rich UI does not appear

Rich UI requires a real TUI, `ui: "auto"`, and an optional `@jackice/pi-ui` version that exports
`@jackice/pi-ui/views/lsp`. Otherwise the tool uses bounded plain text. `ui: "text"` forces this.

## Leftover `jdtls` process

Normal exit, `/lsp off`, reload, and session shutdown terminate the owned process group. An
uninterruptible host crash (`SIGKILL` of Pi) cannot be cleaned up. Check `lsp` status for
`cleanup_failed`; the extension does not kill unknown processes it cannot prove it owns.
