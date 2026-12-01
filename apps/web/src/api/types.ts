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
  /** GitHub truncated the tree, so the snapshot may be missing files. */
  treeTruncated?: boolean;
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

export interface DependencyNode {
  path: string;
  status: FileStatus;
  language: string | null;
}

export interface NeighborEdge extends DependencyNode {
  referenceCount: number;
  referenceKinds: string[];
  specifiers: string[];
  lines: number[];
  typeOnly: boolean;
  mutual: boolean;
  /** Both files are in the focused file's cycle; null when cycles were not computed. */
  inCycle: boolean | null;
}

export interface NeighborList {
  total: number;
  complete: boolean;
  edges: NeighborEdge[];
}

export interface FileCycle {
  computed: boolean;
  inCycle: boolean;
  size: number;
  typeOnlyDependent: boolean;
  paths: string[];
  complete: boolean;
}

export interface FileDependencies {
  snapshot: Snapshot;
  file: DependencyNode;
  outgoing: NeighborList;
  incoming: NeighborList;
  selfReferences: { specifier: string; kind: string; lines: number[] }[];
  unresolved: { total: number; complete: boolean; references: { specifier: string; kind: string; typeOnly: boolean; lines: number[] }[] };
  external: { total: number; complete: boolean; specifiers: { specifier: string; kinds: string[]; count: number; lines: number[] }[] };
  cycle: FileCycle;
  limits: { neighbors: number; unresolved: number; external: number };
}

export interface OverviewNode extends DependencyNode {
  incoming: number;
  outgoing: number;
  cycleId: number | null;
}

export interface OverviewEdge {
  source: string;
  target: string;
  typeOnly: boolean;
  referenceCount: number;
  referenceKinds: string[];
  cycleId: number | null;
}

export interface OverviewCycle {
  id: number;
  size: number;
  typeOnlyDependent: boolean;
  complete: boolean;
  paths: string[];
}

export interface DependencyOverview {
  snapshot: Snapshot;
  complete: boolean;
  limits: { nodes: number; edges: number };
  totals: {
    nodes: number;
    edges: number;
    filesWithoutEdges: number;
    references: { resolved: number; unresolved: number; external: number };
    cycles: number | null;
  };
  nodes: OverviewNode[];
  edges: OverviewEdge[];
  cyclesComputed: boolean;
  cycles: OverviewCycle[];
  topFiles: { path: string; incoming: number; outgoing: number }[];
}

export type FileStatusCounts = Record<FileStatus, number>;

export interface RankedFiles {
  total: number;
  complete: boolean;
  files: { path: string; count: number }[];
}

export interface ArchitectureOverview {
  snapshot: Snapshot;
  /** The tree was not truncated. */
  complete: boolean;
  latestRun: {
    status: string;
    createdAt: string;
    completedAt: string | null;
    errorSummary: string | null;
    isSnapshot: boolean;
  } | null;
  files: {
    /** Files in the run's GitHub tree; null when the run did not record it. */
    inTree: number | null;
    stored: number;
    leftoverFromEarlierTree: number | null;
    byStatus: FileStatusCounts;
    skippedByReason: Record<string, number>;
  };
  languages: {
    totalFiles: number;
    analyzedFiles: number;
    entries: { language: string | null; files: number; analyzedFiles: number; symbols: number }[];
  };
  symbols: {
    total: number;
    byKind: Record<string, number>;
    topFiles: { total: number; complete: boolean; files: { path: string; language: string | null; symbols: number }[] };
  };
  dependencies: {
    edges: { total: number; typeOnly: number };
    references: {
      resolved: number;
      unresolved: number;
      external: number;
      typeOnly: number;
      selfReferences: number;
      externalSpecifiers: number;
    };
    topIncoming: RankedFiles;
    topOutgoing: RankedFiles;
    cycles: {
      computed: boolean;
      edgeBudget: number;
      count: number | null;
      largest: number | null;
      typeOnlyDependent: number | null;
      filesInCycles: number | null;
    };
  };
  health: {
    treeTruncated: boolean;
    leftoverFromEarlierTree: number | null;
    failed: number;
    timedOut: number;
    unanalyzed: number;
    notInSnapshot: number;
    syntaxErrors: number;
    symbolLimitHit: number;
    unresolvedReferences: number;
    failedFiles: { total: number; complete: boolean; files: { path: string; status: string; error: string | null }[] };
  };
  limits: { topFiles: number; failedFiles: number };
}

export interface AiStatus {
  enabled: boolean;
  provider: string | null;
  reason: string | null;
  message?: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export type CitationCurrentStatus = 'current' | 'unchanged' | 'changed' | 'missing';

export interface Citation {
  ordinal: number;
  path: string;
  kind: 'code' | 'docs';
  startLine: number;
  endLine: number;
  citedText: string;
  citedTextSha256: string;
  analysisRunId: string;
  /** Present when read back from a saved conversation. */
  verified?: boolean;
  currentStatus?: CitationCurrentStatus;
}

export type MessageStatus = 'streaming' | 'complete' | 'insufficient_evidence' | 'failed' | 'cancelled';

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: MessageStatus;
  errorCode: string | null;
  analysisRunId: string | null;
  commitSha: string | null;
  stale: boolean;
  createdAt: string;
  completedAt: string | null;
  citations: Citation[];
}

export interface ConversationDetail {
  conversation: { id: string; title: string };
  latestSnapshot: { runId: string; commitSha: string } | null;
  messages: ConversationMessage[];
}

export type AnswerEvent =
  | { event: 'start'; data: { conversationId: string; userMessageId: string; assistantMessageId: string; snapshot: Snapshot; evidenceCount: number } }
  | { event: 'delta'; data: { text: string } }
  | { event: 'citations'; data: { citations: Citation[] } }
  | { event: 'done'; data: { assistantMessageId: string; status: MessageStatus; content: string; rejectedCitations: number } }
  | { event: 'error'; data: { code: string; message: string } };
