/** Response types of the CodeAtlas API (apps/api/src/routes/repositories.ts). Dates are ISO strings. */

export type IngestionJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export type IngestionPhase =
  | 'starting'
  | 'fetching_repository'
  | 'run_created'
  | 'processing_files'
  | 'persisting'
  | 'resolving_dependencies';

export interface IngestionProgress {
  processed?: number;
  total?: number;
  downloaded?: number;
  writeFailures?: number;
}

export interface IngestionJob {
  id: string;
  status: IngestionJobStatus;
  phase: IngestionPhase | null;
  progress: IngestionProgress;
  owner: string;
  repo: string;
  repositoryId: string | null;
  analysisRunId: string | null;
  errorSummary: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface RunSummary {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  commitSha: string;
  analyzerVersion: string;
  startedAt: string | null;
  completedAt: string | null;
  errorSummary: string | null;
}

export interface Repository {
  id: string;
  fullName: string;
  description: string | null;
  defaultBranch: string;
  visibility: string;
  htmlUrl: string;
  indexingStatus: 'pending' | 'queued' | 'indexing' | 'ready' | 'failed';
  lastIndexedAt: string | null;
  latestRun: RunSummary | null;
  latestSucceededRun: RunSummary | null;
  activeJob: IngestionJob | null;
}

/** The analysis run a response was read from (the latest successful one). */
export interface Snapshot {
  runId: string;
  commitSha: string;
  completedAt: string | null;
  analyzerVersion: string;
}

export type FileStatus =
  | 'analyzed'
  | 'skipped'
  | 'timed_out'
  | 'failed'
  | 'binary'
  | 'empty'
  | 'oversized'
  | 'unanalyzed'
  | 'not_in_snapshot';

export interface DirectoryEntry {
  type: 'directory' | 'file';
  name: string;
  path: string;
  fileCount?: number;
  language?: string | null;
  sizeBytes?: number;
  status?: FileStatus;
}

export interface DirectoryListing {
  snapshot: Snapshot;
  path: string;
  entries: DirectoryEntry[];
  nextCursor: string | null;
}

export interface FileSymbol {
  name: string | null;
  qualifiedName: string;
  kind: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  signature: string | null;
  exportType: 'none' | 'named' | 'default';
  modifiers: string[];
}

export interface FileModuleReference {
  ordinal: number;
  kind: string;
  specifier: string | null;
  bindings: { name: string; alias: string; isTypeOnly: boolean }[];
  isTypeOnly: boolean;
  startLine: number;
  endLine: number;
  resolution: 'resolved' | 'unresolved' | 'external' | null;
  resolvedPath: string | null;
}

export interface FileDetail {
  snapshot: Snapshot;
  file: { path: string; language: string | null; sizeBytes: number; status: FileStatus; contentAvailable: boolean };
  analysis: {
    status: string;
    language: string | null;
    skipReason: string | null;
    errorMessage: string | null;
    symbolCount: number;
    moduleReferenceCount: number;
    diagnostics: Record<string, unknown>;
  } | null;
  symbols: FileSymbol[];
  moduleReferences: FileModuleReference[];
  dependencies: { incoming: number; outgoing: number; unresolved: number; external: number };
}

export interface FileContent {
  snapshot: Snapshot;
  path: string;
  content: string;
  sizeBytes: number;
  lineCount: number;
}

export interface SymbolSearchResult {
  path: string;
  name: string | null;
  qualifiedName: string;
  kind: string;
  startLine: number;
  endLine: number;
  signature: string | null;
  exportType: 'none' | 'named' | 'default';
}

export interface SymbolSearchPage {
  snapshot: Snapshot;
  symbols: SymbolSearchResult[];
  nextCursor: string | null;
}
