# U08 — pi-tool-ui 1.2.3 coexistence and visual regression

Environment: Pi 1.7.0, `@jackice/pi-lsp@0.1.3`, `@jackice/pi-tool-ui@1.2.3`,
`@jackice/hashline@0.1.2`, `@jackice/pi-ui@0.9.1` at the agent root, real tmux TUI 120×40,
model `gpt-6-luna`.

## Install resolution

`npm ls --depth=3 @jackice/pi-ui @jackice/pi-tool-ui`:

```text
├─┬ @jackice/pi-lsp@0.1.3
│ └── @jackice/pi-ui@0.9.1 deduped
├─┬ @jackice/pi-tool-ui@1.2.3
│ └── @jackice/pi-ui@0.9.0
└── @jackice/pi-ui@0.9.1 extraneous
```

- Two physical pi-ui copies exist: 0.9.1 at the root, 0.9.0 nested under pi-tool-ui.
- pi-tool-ui 1.2.3 declares an exact Pi 1.6.0 peer; the host is 1.7.0. No forced install was used;
  the mismatch remains a compatibility risk, not a PASS for exact peer resolution.
- No `toolUi` configuration was modified.

## Visual cards

| Tool | Evidence | Observed |
|---|---|---|
| read | `u08-read-bash-lsp.txt` | `read main.go:1-3`, hashline-annotated numbered lines, continuation note |
| bash | `u08-read-bash-lsp.txt` | `$ echo U08`, output `U08`, duration |
| lsp | `u08-read-bash-lsp.txt` | separate rounded `lsp status` card with `✓` |
| write | `u08-write-edit.txt` | `write out.txt` card with content `hello` |
| edit | `u08-write-edit.txt` | `edit out.txt` with `-1 hello` / `+1 bye` |
| hashline | `u08-hashline.txt` | failed malformed patch card, retry note, successful update card `bye → final` |

Execution regression: `out.txt` ended as `final`; all six tools executed in one session without
renderer conflicts.

Remaining U08 gap: `npm ls` exact peer is not satisfied; physical pi-ui duplicate memory impact was
not measured.
