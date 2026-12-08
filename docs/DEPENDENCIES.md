# Dependency Visualization

The **Dependency graph** shows file-level imports from a repository's **latest successful analysis**. It uses the edges and module references that ingestion already stores (see `docs/CODE_INTELLIGENCE.md`). It needs no migration and no new packages.

| View | URL |
| --- | --- |
| Repository picker (no repository open) | `/graph` |
| Repository | `/repositories/:id/dependencies` |
| One file | `/repositories/:id/dependencies?file=<path>` |

Add `types=hide` to either repository URL to hide type-only imports. The sidebar's **Dependency graph** opens the open repository's graph, or the picker from anywhere else. Each repository has a **Dependency graph** tab, and the Code page links to a file's graph with **View dependency graph**.

## What an edge is

One edge means "file A imports file B" in the run. Several imports of the same file are merged into one edge, which keeps:

- `referenceCount`: how many import statements there are
- `referenceKinds`: `import`, `require`, `reexport`, and so on
- `specifiers` and `lines`
- `typeOnly`: true when every import behind the edge is type-only

Imports that don't resolve to a repository file are never edges:

- **External**: bare specifiers such as packages, Node built-ins, and unsupported path aliases.
- **Unresolved**: relative paths that match no file.
- **Self-imports**: resolved to the file itself, so no edge is drawn.

## Cycles

A cycle is a group of two or more files that can each reach the others through imports. Technically, it is a strongly connected component of the run's edge graph, computed with an iterative Tarjan's algorithm.

A cycle is marked **type-only** when it disappears once type-only imports are ignored, so it doesn't affect how the code runs.

Cycles are computed in the API on every request, after the database transaction has ended. Above **50,000 edges** in a run they are not computed: responses say `computed: false` / `cyclesComputed: false`, and the UI says so.

## Consistency

Both endpoints use the explorer's rules (`docs/EXPLORER.md`):

- one `REPEATABLE READ READ ONLY` transaction
- the latest successful run only
- `snapshot` in every response
- a refresh prompt when a newer analysis appears

There are no cursors, so a response is always one consistent snapshot.

Each graph statement has a **5-second timeout**. If it runs out, the response is `503 graph_timeout` and the connection is released.

`snapshot.treeTruncated` is true when GitHub returned an incomplete tree. Files kept from an earlier analysis can still be import targets; they have the status `not_in_snapshot`. Imports of other files that are missing from the tree are unresolved. Both views warn when this happens.

## API

Both endpoints require a user. They return the explorer's errors: `repository_not_found`, `not_analyzed`, `invalid_request` and `file_not_found`.

### `GET /api/v1/repositories/:id/dependencies`

The repository graph, but only when it fits within **500 files and 2,000 edges**:

```json
{
  "snapshot": { "runId": "…", "commitSha": "…", "completedAt": "…", "analyzerVersion": "…", "treeTruncated": false },
  "complete": true,
  "limits": { "nodes": 500, "edges": 2000 },
  "totals": { "nodes": 10, "edges": 9, "filesWithoutEdges": 1,
              "references": { "resolved": 11, "unresolved": 1, "external": 2 }, "cycles": 2 },
  "nodes": [{ "path": "src/a.ts", "status": "analyzed", "language": "typescript", "incoming": 1, "outgoing": 4, "cycleId": 1 }],
  "edges": [{ "source": "src/a.ts", "target": "src/b.ts", "typeOnly": false, "referenceCount": 1, "referenceKinds": ["import"], "cycleId": 1 }],
  "cyclesComputed": true,
  "cycles": [{ "id": 1, "size": 2, "typeOnlyDependent": false, "complete": true, "paths": ["src/a.ts", "src/b.ts"] }],
  "topFiles": []
}
```

- **Over the limit:** `complete` is `false`, and `nodes` and `edges` are empty (never a partial graph). `topFiles` then lists the 50 files with the most imports plus importers.
- **`cycles`:** the 100 largest, each with at most 50 paths.
- **Node `status`:** a Phase 2 file status, for example `not_in_snapshot` or `skipped` for non-code targets such as `package.json`.

### `GET /api/v1/repositories/:id/dependencies/file?path=<path>`

One file and its immediate neighbors (depth 1):

```json
{
  "snapshot": { "…": "…" },
  "file": { "path": "src/a.ts", "status": "analyzed", "language": "typescript" },
  "outgoing": { "total": 4, "complete": true, "edges": [
    { "path": "src/b.ts", "status": "analyzed", "language": "typescript", "referenceCount": 1,
      "referenceKinds": ["import"], "specifiers": ["./b"], "lines": [1], "typeOnly": false, "mutual": true, "inCycle": true } ] },
  "incoming": { "total": 1, "complete": true, "edges": [] },
  "selfReferences": [{ "specifier": "./a", "kind": "import", "lines": [6] }],
  "unresolved": { "total": 1, "complete": true, "references": [{ "specifier": "./missing", "kind": "import", "typeOnly": false, "lines": [5] }] },
  "external": { "total": 1, "complete": true, "specifiers": [{ "specifier": "react", "kinds": ["import"], "count": 2, "lines": [3, 4] }] },
  "cycle": { "computed": true, "inCycle": true, "size": 2, "typeOnlyDependent": false, "paths": ["src/a.ts", "src/b.ts"], "complete": true },
  "limits": { "neighbors": 200, "unresolved": 500, "external": 200 }
}
```

- **Limits:** at most 200 neighbors in each direction, sorted by path in byte order. Lists also stop at 500 unresolved groups and 200 external specifiers, and each entry keeps at most 100 line numbers. `total` and `complete` show when a list was cut short.
- **`lines`:** for `outgoing` edges these are in the focused file; for `incoming` edges they are in the importing file.
- **`inCycle`:** true when the neighbor is in the focused file's cycle. It is `null` when cycles weren't computed.
- **External references:** grouped by their exact specifier, with no package-name normalization.

### Query cost

- **Outgoing edges:** use the unique index's `(run, source)` prefix.
- **Incoming edges:** use `dependency_edges_target_idx` and filter by run.
- **The repository view:** reads the run's edges through `dependency_edges_run_idx`.
- **Cycle detection:** loads every edge of the run as path pairs, so its cost grows with the run's edge count.

Analysis runs are never pruned, so the incoming-edge lookup grows with the number of runs. If measurements show it matters, an additive `(analysis_run_id, target_file_id)` index is the fix.

## UI

- **File search:** at the top of every dependency view. It searches the connected files the repository view already loaded (every path containing all the typed words; file names that start with the query first, then more connected files), so it makes no extra request. Enter opens the top match.
- **One file:** a legend (importers ←, import, type-only, cycle, → imports), then importers on the left, the file in the middle, its imports on the right, drawn in plain SVG (up to 25 per side).
  - Clicking a file focuses on it. **View source** opens it in the Code tab, and each line number links to that line.
  - Type-only imports are dashed and tagged "type only".
  - Cycle members are marked ↻ and "in cycle".
  - Mutual imports are tagged "mutual".
  - External packages, unresolved imports and self-imports are lists, not nodes.
- **Repository:** the graph first, then supporting detail.
  - For complete graphs of up to 150 connected files: a left-to-right layered drawing in which importers come before what they import, and each cycle's files share a column.
  - Above that limit (the limit stays: larger drawings are unreadable): "Explore the graph one file at a time", which says why the whole graph isn't drawn, that every dependency is loaded, and offers the 8 most connected files as starting points next to the search.
  - Then a repository summary (totals), cycles (largest first) and the 20 most connected files.
- **Accessibility:** each drawing has a text summary (`role="img"`). The lists carry the same information for keyboard and screen-reader users. At 760 px and narrower only the lists are shown, with a note to widen the window for the drawing.
- **Untrusted content:** file names and specifiers are rendered only as text.
