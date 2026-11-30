# Second independent review — 0.1.2 → 0.1.3

Reviewer: read-only OMP `reviewer`, target `0fd13ee` (0.1.2). First-review regressions were confirmed
fixed. The review raised two high and five medium findings; all were fixed in 0.1.3 and covered by
tests.

| Finding | Severity | Fix |
|---|---|---|
| Model text dropped cursor, truncation and warnings, making `page` unusable | high | `bridge.execute` prefixes bounded `status`, `truncated`, `cursor`, and warning lines before the final 12 KiB bound |
| Intermediate pager pages lost structured records | high | capture the pre-advance offset before slicing `records` |
| Unreclaimed process groups allowed same-key restart; dispose missed in-flight crash cleanup | medium | track per-instance stop promises, await them on dispose, block keys with live orphan groups and reclaim their slot when gone |
| Re-enable checked the leader PID only | medium | check process-group liveness (`kill(-pid)`) before clearing an orphan |
| Server error text bypassed sanitization | medium | sanitize at `error()` for content and message |
| Details reported the page size as the total | medium | omit `total`, set `unknownTotal` for truncated/paged results |
| `reload` bypassed language-disable vetoes | medium | apply project/user disable checks before `manager.reload` |

Retest after fixes: `typecheck`, `lint`, 141 tests, `build`, registry install of `@jackice/pi-lsp@0.1.3`,
and a live Go definition (`main.go:7:18`). No third-party review was run after the fixes; the fixes
are test-verified, and this limitation is explicit.
