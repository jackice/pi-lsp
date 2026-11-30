# PTY rich UI acceptance

Environment: macOS arm64, Pi 1.7.0, `@jackice/pi-lsp@0.1.2`, `@jackice/pi-ui@0.9.1`, tmux 3.8,
120×40 then 80×30, real Go fixture, model `gpt-6-luna`.

The TUI was run with only the `lsp` tool enabled (`--tools lsp`) so the model must exercise the LSP
path.

## Results

| Scenario | Evidence | Observed |
|---|---|---|
| definition success | `pty-definition.txt` | rounded Panel, title `lsp definition`, `✓`, `main.go:7:18` |
| expanded (`Ctrl+O`) | `pty-expanded.txt` | card remains, no duplicate body, no crash |
| resize to 80×30 | `pty-resized-80x30.txt` | Panel re-renders at 80 columns, no overflow |
| error status | `pty-error.txt` | `✗` card with `status: error`, body `line 999 is outside the file` |
| history replay | `pty-history-replay.txt` | after `/quit` and resuming the same session ID, the stored details render as the same rich card without a new tool call |
| no optional UI | `pty-fallback-no-pi-ui.txt` | plain text `main.go:7:18`, no Panel border; tool status unchanged |
| partial → final | `pty-partial-stream.txt` | first a `○` card with `query in progress`, then replaced by the `✓` final card |
| runtime cancel | `pty-cancel-pending.txt`, `pty-cancel.txt` | pending `○` card, then after Escape a `?` card with `status: cancelled`; no late final result |
| live theme switch | `pty-theme-before-ansi.txt`, `pty-theme-after-ansi.txt` | same card text, border/title SGR changes from truecolor `38;2;95;168;204` / `38;2;104;183;141` to 256-color `38;5;4` / `38;5;2` |

The rich card is distinguished from the text fallback by the Panel border (`╭ … ╮`, `╰ … ╯`) and the
`lsp definition` title; the fallback transcript contains neither.

## Commands

```sh
tmux new-session -d -s pilsp -x 120 -y 40 \
  "env HOME=$HOME PATH=$PATH http_proxy=$http_proxy https_proxy=$https_proxy all_proxy=$all_proxy \
   TERM=xterm-256color pi --agent-dir /tmp/pi-lsp-pty --lsp --tools lsp \
   --tui-mode regular --no-session -nc"
tmux send-keys -t pilsp "Use the lsp tool with action=definition, file=main.go, line=11, column=16. Reply with the result." Enter
tmux capture-pane -p -S -300 -t pilsp
```

Only `@jackice/pi-ui@0.9.1` was installed at the agent package root. No physical
`@earendil-works/pi-tui` copy was present, so Pi's host modules were not shadowed. Without pi-ui, the
same session uses the bounded text fallback.

## Not covered

- 1000-card heap replay (unit-level renderer tests and details bounds cover the non-PTY part).
- Cancellation at every protocol phase (startup handshake, pull diagnostics); the live cancel covers an
  in-flight query request.
