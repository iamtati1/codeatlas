# Architecture Overview

The **Architecture** tab (`/repositories/:id/architecture`) summarizes a repository's **latest successful analysis**: files, languages, symbols, dependencies, and analysis health. It reads only data that ingestion already stores. It adds no migration, index, cache, chart library or background work.

The Overview tab is unchanged and still shows live ingestion. The Architecture tab shows only the analyzed snapshot.

## Snapshot

One request reads every number inside one `REPEATABLE READ READ ONLY` transaction, from the latest successful run (`completed_at DESC NULLS LAST, created_at DESC`). The rules are the explorer's (`docs/EXPLORER.md`). The endpoint also uses the dependency graph's 5-second statement timeout (`503 graph_timeout`).

| State | Response |
| --- | --- |
| A successful run exists | `200`, metrics from that run |
| A newer run is queued or running | `200`, the same snapshot; `latestRun.status` is `running`, `isSnapshot: false` |
| A newer run failed | `200`, the same snapshot; `latestRun` has the failure's `errorSummary` |
| No successful run | `404 not_analyzed`, with `details.latestRunStatus` |
| Truncated GitHub tree | `200`, `complete: false`, `snapshot.treeTruncated: true` |

A newer run's progress is never mixed into the numbers.

## API

`GET /api/v1/repositories/:repositoryId/architecture`

The endpoint takes no query parameters. It requires a user and the owner's repository; otherwise it returns `404 repository_not_found` (also for malformed ids) or `401`.

```json
{
  "snapshot": { "runId": "…", "commitSha": "…", "completedAt": "…", "analyzerVersion": "…", "treeTruncated": false },
  "complete": true,
  "latestRun": { "status": "succeeded", "createdAt": "…", "completedAt": "…", "errorSummary": null, "isSnapshot": true },
  "files": {
    "inTree": 16, "stored": 16, "leftoverFromEarlierTree": 0,
    "byStatus": { "analyzed": 6, "skipped": 5, "timed_out": 1, "failed": 1, "binary": 1, "empty": 1,
                  "oversized": 1, "unanalyzed": 0, "not_in_snapshot": 0 },
    "skippedByReason": { "unsupported_language": 2, "generated_path": 1, "empty": 1, "minified": 1 }
  },
  "languages": { "totalFiles": 16, "analyzedFiles": 6,
                 "entries": [{ "language": "typescript", "files": 9, "analyzedFiles": 4, "symbols": 12 },
                             { "language": null, "files": 3, "analyzedFiles": 0, "symbols": 0 }] },
  "symbols": { "total": 14,
               "byKind": { "function": 4, "class": 1, "interface": 0, "type": 1, "variable": 7, "method": 1, "enum": 0, "module": 0, "unknown": 0 },
               "topFiles": { "total": 6, "complete": true, "files": [{ "path": "src/many.ts", "language": "typescript", "symbols": 4 }] } },
  "dependencies": {
    "edges": { "total": 4, "typeOnly": 1 },
    "references": { "resolved": 4, "unresolved": 1, "external": 3, "typeOnly": 1, "selfReferences": 0, "externalSpecifiers": 2 },
    "topIncoming": { "total": 2, "complete": true, "files": [{ "path": "src/util.ts", "count": 3 }] },
    "topOutgoing": { "total": 4, "complete": true, "files": [{ "path": "lib/legacy.js", "count": 1 }] },
    "cycles": { "computed": true, "edgeBudget": 50000, "count": 1, "largest": 2, "typeOnlyDependent": 0, "filesInCycles": 2 }
  },
  "health": { "treeTruncated": false, "leftoverFromEarlierTree": 0, "failed": 1, "timedOut": 1, "unanalyzed": 0,
              "notInSnapshot": 0, "syntaxErrors": 1, "symbolLimitHit": 1, "unresolvedReferences": 1,
              "failedFiles": { "total": 2, "complete": true, "files": [{ "path": "src/crash.ts", "status": "failed", "error": "…" }] } },
  "limits": { "topFiles": 10, "failedFiles": 20 }
}
```

How to read the response:

- **Every key is always present.** Status keys, skip reasons and symbol kinds appear even when they are 0, so `0` is a confirmed zero.
- **`null` means unknown, not zero.** This applies to `inTree` and `leftoverFromEarlierTree` (when the run didn't record its tree size), and to the cycle fields when `computed` is `false`.
- **Capped lists** (`topFiles`, `topIncoming`, `topOutgoing`, `failedFiles`) carry `total` and `complete`.

## Metric definitions

| Metric | Source and calculation |
| --- | --- |
| `files.inTree` | `analysis_runs.stats.totalFiles`: the number of files in the run's GitHub tree. |
| `files.stored` | `repository_files` rows for the repository, as they are in the snapshot. |
| `files.leftoverFromEarlierTree` | `stored − inTree`, never negative. Only a truncated tree leaves earlier files behind. |
| `files.byStatus` | Phase 2's `classifyFile`, in this order: binary → empty (0 bytes) → oversized (no content hash) → the run's `file_analyses.status` → `unanalyzed` (has chunks in the run) → `not_in_snapshot`. SQL groups files by those inputs, and the TypeScript classifier labels each group. |
| `files.skippedByReason` | `file_analyses.skip_reason` for skipped files. Unknown future reasons are kept, not dropped. |
| `complete` | `!snapshot.treeTruncated`, from `stats.treeTruncated`. |
| `languages.entries` | `repository_files.language`, which ingestion sets from the **file extension**: `javascript`, `typescript`, `tsx`, or `null` ("Not recognized"). "Not recognized" is never merged into a language. |
| Language shares | Share of files uses `languages.totalFiles` (stored files). Share of analyzed uses `languages.analyzedFiles`. A zero denominator shows "—". |
| `languages.entries[].symbols` | Symbols in the run, joined to their file's language. |
| `symbols.byKind` | `count(*)` of the run's `symbols` by kind. A class and each of its methods are separate declarations, so nothing is counted twice. |
| `symbols.topFiles` | `file_analyses.symbol_count`, the number of symbol rows stored for each file. |
| `dependencies.edges` | Phase 3's file-level `imports` edges for the run. `typeOnly` counts edges whose every import is type-only. |
| `dependencies.references` | `module_references` by resolution: import statements, not file pairs. `externalSpecifiers` counts distinct external specifiers exactly as written. |
| `topIncoming` / `topOutgoing` | Edge counts per target or source file. At most 10 each, most first, then by path in byte order. |
| `dependencies.cycles` | Phase 3's `analyzeCycles` over the run's edges. It isn't computed above 50,000 edges, and then `computed` is `false` and the counts are `null`. `typeOnlyDependent` counts cycles that exist only through type-only imports. |
| `health.syntaxErrors` | Analyzed files whose `diagnostics.hasSyntaxErrors` is true. |
| `health.symbolLimitHit` | Files whose `diagnostics.limitHit` is `max_symbols`: their symbols beyond 5,000 were not stored. |
| `health.failedFiles` | `file_analyses` rows with status `failed` or `timed_out`, with the error. At most 20, by path. |

**Not used:** `analysis_runs.stats` work counters, such as `filesSkipped` (which counts files reused unchanged) and `filesAnalyzed`. They describe one ingestion's work, not the snapshot. A file reused from the previous run is counted by its copied `file_analyses` row.

## Known limitations

- **Language coverage.** Only JavaScript and TypeScript are recognized. Every other file is "Not recognized", and the tab says that this reflects analyzer coverage.
- **Leftover files in a truncated tree.** When the tree was truncated, a leftover file that is binary, empty or oversized is counted under that status rather than as `not_in_snapshot`. The tree's file list isn't stored, only its size, so it can't be told apart. The total in `leftoverFromEarlierTree` is still exact.
- **Cycle detection cost.** Cycle detection loads every edge of the run, as on the Dependencies tab.
- **No caching.** Each request aggregates over the run's files, symbols, references and edges.

## UI

The tab has five sections:

1. **Repository summary:** cards and a table of file outcomes, each with its share of stored files.
2. **Languages:** a table with "Not recognized" last and an explanation of what it means.
3. **Symbols:** declarations by kind, and the files with the most symbols.
4. **Dependencies:** edges and import statements, external packages, cycles (or "Not computed"), and the most imported and most importing files.
5. **Analysis health:** whether the snapshot is complete, the problems found, and failed files with their error messages (rendered as text).

Every table holds real numbers; the bars are decorative. Files link to the Code tab or to their dependency neighborhood. Below 760 px the columns stack, and wide tables scroll inside their own box.
