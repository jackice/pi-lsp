# LT06/LT07/LT12/LT18 variant coverage

All entries are automated tests under `test/`; commands are `npm run test:unit`,
`npm run test:protocol`, `npm run test:integration`.

## LT06 — synchronization

| Variant | Test |
|---|---|
| numeric Full/Incremental, open/close | `document-store.test.ts` opens/changes, monotonic versions |
| numeric None | new: tracks without notifications |
| object openClose=false, change=0 | existing: tracks without notifications |
| object openClose=false, change=2 | existing: unsupported |
| object incremental | new: full-range replacement |
| object openClose=true, change=0 | existing: close + reopen, version increments |
| duplicate hash | existing: no re-send |
| LRU close | existing: evicts non-in-use document |
| version high-water full | new: E_BUSY |

## LT07 — diagnostics freshness

| Variant | Test |
|---|---|
| old/future/missing version | `diagnostics.test.ts` stale/future/unverified |
| no prior fresh + no version | new: accepted unverified |
| URI no longer tracked | new: rejected |
| continuous edits | new: v2 fresh, v3 fresh, old v2 rejected |
| pull unchanged / changed version | existing: resultId reuse and re-pull |
| pull timeout recovery | new: timeout then full result |
| malformed response | existing: protocol error |

## LT12 — bounded results and cursors

| Variant | Test |
|---|---|
| 10k references | new: 5-item page, ≤6 KiB, cursor, next page |
| cursor cross-owner | new: page returns denied |
| cursor after untrusted / language disabled | new: denied |
| target file rewritten | existing: page stale |
| server reload | existing: page stale |
| huge hover | existing: 2 KiB bound |

## LT18 — resource limits

| Variant | Test |
|---|---|
| all active servers leased | new: E_BUSY, no eviction of leased server |
| queued start cancelled while another starts | new: E_CANCELLED, first start survives |
| maxActive eviction | existing: LRU unleased eviction |
| singleflight | existing: concurrent acquire shares one generation |
| in-flight start cancel | existing: waiter abort terminates start |

Aggregate: 155 tests pass (17 files). These are platform-independent; Linux x64 unit/protocol was
re-run before the latest tests; Windows remains out of scope.
