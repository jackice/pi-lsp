# Fourth independent review — 0.1.5 → 0.1.6

Reviewer: read-only OMP `reviewer` on `0.1.5`. No blocker or high; no new medium from the 0.1.5
diff. One medium pre-existing edge remained:

| Finding | Severity | Fix |
|---|---|---|
| After awaiting a STOPPING generation, `acquire` did not re-check the orphan map, so a same-key restart could race an unclean crash cleanup | medium | re-check `blockOrphan(key)` after `waitForStop` before `startAttempt` |

Retest after fix: typecheck, lint, 143 tests, build, npm publish `0.1.6`. No fifth review was run;
the change is a single guarded branch.

Residual known limitations: SIGKILL reaping is not absolute, exact pi-tool-ui peer mismatch,
headless view-load count, Java live data-dir removal, and full LT matrix items not listed as run.
