-- CodeAtlas initial relational schema (PostgreSQL 16+)
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE repository_visibility AS ENUM ('public', 'private', 'internal');
CREATE TYPE indexing_status AS ENUM ('pending', 'queued', 'indexing', 'ready', 'failed');
CREATE TYPE analysis_status AS ENUM ('queued', 'running', 'succeeded', 'failed', 'cancelled');
CREATE TYPE symbol_kind AS ENUM ('function', 'class', 'interface', 'type', 'variable', 'method', 'enum', 'module', 'unknown');
CREATE TYPE edge_kind AS ENUM ('imports', 'calls', 'extends', 'implements', 'references', 'contains');

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE github_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  github_user_id BIGINT NOT NULL UNIQUE,
  github_login TEXT NOT NULL,
  encrypted_token_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, github_login)
);

CREATE TABLE repositories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  github_account_id UUID REFERENCES github_accounts(id) ON DELETE SET NULL,
  github_repository_id BIGINT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  description TEXT,
  default_branch TEXT NOT NULL,
  visibility repository_visibility NOT NULL,
  html_url TEXT NOT NULL,
  head_commit_sha TEXT,
  indexing_status indexing_status NOT NULL DEFAULT 'pending',
  last_indexed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_user_id, full_name)
);
CREATE INDEX repositories_owner_idx ON repositories(owner_user_id);

CREATE TABLE repository_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  language TEXT,
  size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  content_sha256 TEXT NOT NULL,
  blob_sha TEXT,
  is_binary BOOLEAN NOT NULL DEFAULT false,
  is_ignored BOOLEAN NOT NULL DEFAULT false,
  indexed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repository_id, path)
);
CREATE INDEX repository_files_repo_idx ON repository_files(repository_id);

CREATE TABLE analysis_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  analyzer_version TEXT NOT NULL,
  status analysis_status NOT NULL DEFAULT 'queued',
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  error_summary TEXT,
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX analysis_runs_repo_created_idx ON analysis_runs(repository_id, created_at DESC);

CREATE TABLE symbols (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_file_id UUID NOT NULL REFERENCES repository_files(id) ON DELETE CASCADE,
  qualified_name TEXT NOT NULL,
  kind symbol_kind NOT NULL DEFAULT 'unknown',
  start_line INTEGER NOT NULL CHECK (start_line > 0),
  end_line INTEGER NOT NULL CHECK (end_line >= start_line),
  signature TEXT,
  analysis_run_id UUID REFERENCES analysis_runs(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repository_file_id, qualified_name, start_line, analysis_run_id)
);
CREATE INDEX symbols_file_idx ON symbols(repository_file_id);

CREATE TABLE dependency_edges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  analysis_run_id UUID NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  source_symbol_id UUID REFERENCES symbols(id) ON DELETE CASCADE,
  target_symbol_id UUID REFERENCES symbols(id) ON DELETE CASCADE,
  source_file_id UUID NOT NULL REFERENCES repository_files(id) ON DELETE CASCADE,
  target_file_id UUID NOT NULL REFERENCES repository_files(id) ON DELETE CASCADE,
  kind edge_kind NOT NULL,
  confidence NUMERIC(4,3) NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_file_id <> target_file_id OR source_symbol_id IS NOT NULL)
);
CREATE INDEX dependency_edges_run_idx ON dependency_edges(analysis_run_id);
CREATE INDEX dependency_edges_source_idx ON dependency_edges(source_file_id);
CREATE INDEX dependency_edges_target_idx ON dependency_edges(target_file_id);

CREATE TABLE code_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_file_id UUID NOT NULL REFERENCES repository_files(id) ON DELETE CASCADE,
  analysis_run_id UUID REFERENCES analysis_runs(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  start_line INTEGER NOT NULL CHECK (start_line > 0),
  end_line INTEGER NOT NULL CHECK (end_line >= start_line),
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  embedding JSONB,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repository_file_id, analysis_run_id, chunk_index)
);
CREATE INDEX code_chunks_file_idx ON code_chunks(repository_file_id);

CREATE TABLE conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New conversation',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_repo_idx ON conversations(user_id, repository_id);

CREATE TABLE messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  model TEXT,
  token_usage JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_created_idx ON messages(conversation_id, created_at);

COMMIT;
