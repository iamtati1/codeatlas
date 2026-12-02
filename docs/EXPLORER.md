# Repository Explorer

The explorer is a read-only view of a repository's **latest successful analysis**. It has two pages in the web app and four endpoints in the API.

| Page | URL |
| --- | --- |
| Code | `/repositories/:id/code?path=<folder>&file=<file>&line=<n>` |
| Symbols | `/repositories/:id/symbols?q=<text>&kind=<kind>` |

Everything that is on screen is in the URL, so any folder, file, line or search can be linked to.

## Snapshot consistency

Each API request runs inside one `REPEATABLE READ READ ONLY` transaction (`database/read-snapshot.ts`). The request picks the latest successful run (`completed_at DESC NULLS LAST, created_at DESC`) and reads everything else from that same database snapshot, so one response never mixes two analysis runs, even if an ingestion commits while it is being read.

Every response includes the run it came from:

```json
{ "snapshot": { "runId": "…", "commitSha": "…", "completedAt": "…", "analyzerVersion": "…", "treeTruncated": false } }
```

Across requests, the web app remembers the first `runId` a page saw. If a later response has a different one, it shows **"A newer analysis of this repository is available"** with a Refresh button instead of quietly mixing runs on one screen.

`treeTruncated` is true when GitHub returned an incomplete tree for that run.

Only the latest successful run can be explored. Choosing an older run is not supported.

## API

All endpoints require a user (see "Development identity" in `docs/INGESTION.md`). A repository that does not exist, belongs to another user, or has a malformed id returns `404 repository_not_found`.

Paths are repository-relative with `/` separators: no leading or trailing `/`, no `\`, no NUL, no empty, `.` or `..` segments, and at most 1,024 characters. Anything else is `400 invalid_request`.

### `GET /api/v1/repositories/:id/tree?path=&limit=&cursor=`

Lists **one** folder level (the root when `path` is omitted). Folders come first, then files, each sorted by name in byte order. A folder entry has a `fileCount` of every file beneath it; a file entry has `language`, `sizeBytes` and `status`.

- `limit`: 1–500, default 200. If there are more entries, `nextCursor` is set; pass it back as `cursor`.
- `404 path_not_found` for a folder that has no files in the snapshot.

### `GET /api/v1/repositories/:id/files?path=`

One file's metadata, its analysis outcome, **all** of its symbols and module references (not paginated), and dependency counts:

- `outgoing`: internal files it imports (from `dependency_edges`)
- `incoming`: files that import it
- `external` and `unresolved`: module references by resolution

`404 file_not_found` when the path is not a file in the snapshot.

### `GET /api/v1/repositories/:id/files/content?path=`

The file's source exactly as stored. Content is rebuilt from the run's code chunks, then its UTF-8 size and SHA-256 are checked against the values recorded at ingestion.

- `409 content_unavailable` with `details.reason` of `binary`, `oversized` (over the 1 MB ingestion limit), or `not_in_snapshot`.
- `500 content_integrity_error` if the rebuilt content does not match its recorded size or hash. This should never happen; it is logged.

### `GET /api/v1/repositories/:id/symbols?q=&kind=&limit=&cursor=`

Searches every symbol in the snapshot.

- `q`: up to 200 characters, a case-insensitive substring of the qualified name (`Router.handle`). `%`, `_` and `\` are matched literally.
- `kind`: one of `function`, `class`, `interface`, `type`, `variable`, `method`, `enum`, `module`, `unknown`.
- `limit`: 1–100, default 50.
- Results are ordered by qualified name, then path, then position, in byte order.

There is no trigram index. Substring search scans the run's symbols, which is fine at current repository sizes. Revisit this if search becomes slow.

### Errors shared by all endpoints

| Status | Code | Meaning |
| --- | --- | --- |
| 404 | `not_analyzed` | No successful run yet. `details.latestRunStatus` is the latest run's status, or `null`. |
| 400 | `invalid_cursor` | The cursor is malformed. |
| 409 | `snapshot_changed` | The cursor belongs to an earlier run. Start again without a cursor. |
| 503 | `query_timeout` | A database statement ran past the 5-second limit, so the read was cancelled and its connection released. Try again or narrow the request. |

Cursors are opaque and tied to the run they were issued for. The web app handles `snapshot_changed` by reloading from the first page.

## File status

| Status | Meaning |
| --- | --- |
| `analyzed`, `skipped`, `failed`, `timed_out` | The analyzer's outcome for this file in this run. |
| `unanalyzed` | Stored, but the analyzer did not record an outcome. |
| `binary` | Binary content is never stored. |
| `empty` | Zero bytes. |
| `oversized` | Over the ingestion size limit, so the content was not stored. |
| `not_in_snapshot` | Left over from an earlier ingestion. The latest GitHub tree was truncated, so the file was neither confirmed nor removed. |

## Untrusted content

Repository content is untrusted. Source is rendered only as React text inside `<pre>` (never as HTML), so markup in a file is shown literally. A test covers a `<script>` tag and an `onerror` attribute.

## Layout

At widths above 760 px the Code page shows the folder and the file side by side. At 760 px and below, it shows one pane at a time, with a **Back to folder** link from the file.
