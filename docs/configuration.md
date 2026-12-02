# Configuration

`pi-lsp` reads two files. Nothing starts a language server until a session enables the tool with
`enabled: true` in the user config, `/lsp on`, `--lsp` at startup, or the SDK option. Enabling only
registers the owner; the first real query starts a server.

## User configuration

Path: `join(getAgentDir(), "lsp.json")` (normally `~/.pi/agent/lsp.json`; `--agent-dir` and
`PI_CODING_AGENT_DIR` are honored).

```json
{
  "version": 1,
  "enabled": true,
  "masonBin": "/Users/me/.local/share/nvim/mason/bin",
  "systemPathDirs": ["/opt/homebrew/bin"],
  "maxServers": 2,
  "warmOnEdit": false,
  "ui": "auto",
  "diagnosticsAttachment": true,
  "servers": {
    "go": { "command": ["/opt/homebrew/bin/gopls", "serve"] },
    "java": {
      "command": ["/Users/me/.local/share/nvim/mason/bin/jdtls"],
      "javaHome": "/opt/homebrew/opt/openjdk"
    }
  },
  "languages": { "rust": { "disabled": false } },
  "projects": {
    "/Users/me/src/trusted-project": {
      "servers": {
        "python": { "command": ["/Users/me/src/trusted-project/.venv/bin/basedpyright-langserver", "--stdio"] }
      }
    }
  }
}
```

| Key | Meaning |
|---|---|
| `enabled` | Literal boolean. `true` enables the tool on every real session start; default/missing/false stays off. Invalid values are ignored with a warning. |
| `masonBin` | Absolute Mason `bin` directory. Without it, `$XDG_DATA_HOME/nvim/mason/bin` (or `~/.local/share/nvim/mason/bin`) is used. |
| `systemPathDirs` | Additional authorized executable directories. Entries must be absolute. |
| `maxServers` | Active server budget per Pi process, 1–5. Default 2. |
| `warmOnEdit` | Background-start diagnostics after successful edits in an enabled, trusted session. Never blocks the edit; default false. |
| `ui` | `auto` (rich UI when TUI and `@jackice/pi-ui` ≥ 0.9.1 are available) or `text`. |
| `diagnosticsAttachment` | Attach bounded diagnostics after successful edits. Default true. |
| `servers.<lang>.command` | Explicit argv array. `shell=false`; the program must be absolute or a bare name searched in authorized directories. |
| `servers.<lang>.env` | Extra environment variables for that server. |
| `servers.<lang>.javaHome` | JDK home for JDT LS. Must be Java 21+. |
| `projects` | Per-canonical-worktree authorization for project-local programs. Keys must be absolute canonical paths. |

Unknown keys are reported as configuration warnings and ignored. Invalid config disables only the
affected LSP features; it does not break Pi or other tools.

Priority: safety gates (Plan Mode, untrusted project, unreclaimed process) and project
`enabled: false` always win; then the current session's `/lsp on|off`; then SDK `enabled: true` /
`--lsp`; then user `enabled: true`; default off. `enabled: false` only stops automatic activation —
`/lsp on` is still allowed. The file is not watched; edits apply to the next real session start or
reload.

## Project configuration

Path: `<canonical-worktree>/.pi/lsp.json`.

```json
{
  "enabled": false,
  "languages": { "java": { "disabled": true } },
  "roots": { "go": "." }
}
```

Project files may only disable features or declare non-executable roots. Executable paths, argv, or
environment variables in a project file are rejected. A symlink that resolves outside the worktree
is ignored.

## Program discovery order

1. Explicit absolute `command[0]`.
2. Bare command searched in `systemPathDirs`, then the process `PATH`, then the Mason bin.
3. Built-in default (`gopls serve`, `basedpyright-langserver --stdio` with `pyright-langserver`
   fallback, `rust-analyzer`, `typescript-language-server --stdio`, `jdtls`).

Programs inside the worktree (including `node_modules/.bin` and virtualenvs) require both:
a user `projects[<canonical-worktree>]` authorization and a trusted workspace. The extension
re-checks the canonical target immediately before spawning to avoid a symlink swap.

## Java

JDT LS 1.60 requires Java 21 or newer. The extension checks `java -version` before starting and
reports a clear error instead of starting an incompatible server. Set `servers.java.javaHome` to a
compatible JDK; the project JDK can be different.

Each server generation gets an exclusive data directory under
`getAgentDir()/cache/pi-lsp/jdtls/`. Directories are removed only after the owned process group is
confirmed gone. Stale directories older than 24 hours are reclaimed only when the recorded process
group is no longer alive.

## UI

The text path is always complete. Rich UI loads `@jackice/pi-ui` lazily only in a real TUI session;
a missing or incompatible optional package falls back to bounded plain text for the session.
