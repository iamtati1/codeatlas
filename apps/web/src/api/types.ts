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
