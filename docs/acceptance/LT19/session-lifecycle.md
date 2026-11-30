# LT19 — owner replacement and reload

Real Pi 1.7.0 TUI in tmux, `@jackice/pi-lsp@0.1.3`, gopls through `masonBin`, 120×40.

| Step | Evidence | Observed |
|---|---|---|
| start gopls | `new-before.txt` | `/lsp status` → `lsp enabled; go READY` |
| `/new` #1 | `new-1.txt` | `/lsp on` then status → `no language servers running` |
| `/new` #2–#3 | `new-3.txt` | same; no old owner server reused |
| `/reload` | `reload.txt` | `/lsp status` → `lsp disabled` |
| resume | `resume.txt` | `--session ptyhist` restores the stored rich `lsp definition` card from details |
| fork | `fork.txt` | `--fork ptyhist` creates a new session with the same replayed card |

Each new owner starts disabled and creates a fresh runtime; the old owner’s server is gone before
the new status query. `--lsp` applies to startup only.

Not covered: Java data-dir removal after a live Java generation (the data-dir
lock/release and 24h reclaim paths are covered by `test/unit/jdtls-data.test.ts`).
