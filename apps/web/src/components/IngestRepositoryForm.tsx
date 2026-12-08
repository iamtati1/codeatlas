import { Eye, Github } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, inProgressJobId } from '../api/client';
import type { IngestionJob } from '../api/types';
import { useDemoAccess } from '../lib/demo-access';
import { parseRepositoryInput } from '../lib/github';
import { errorMessage } from './states';

interface IngestRepositoryFormProps {
  /** Called with the queued job, or with the already-active job on a duplicate request. */
  onQueued: (job: IngestionJob, alreadyActive: boolean) => void;
}

export function IngestRepositoryForm({ onQueued }: IngestRepositoryFormProps) {
  const { readOnly } = useDemoAccess();
  const [value, setValue] = useState('');
  const [message, setMessage] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = parseRepositoryInput(value);

    if (!parsed.ok) {
      setMessage({ kind: 'error', text: parsed.message });
      return;
    }

    setSubmitting(true);
    setMessage(null);

    try {
      const { job } = await api.queueIngestion({ owner: parsed.owner, repo: parsed.repo });
      setValue('');
      onQueued(job, false);
    } catch (error) {
      const existingJobId = inProgressJobId(error);

      if (existingJobId) {
        try {
          const { job } = await api.getIngestion(existingJobId);
          setMessage({ kind: 'info', text: `${job.owner}/${job.repo} is already being ingested.` });
          onQueued(job, true);
        } catch (lookupError) {
          setMessage({ kind: 'error', text: errorMessage(lookupError) });
        }
      } else {
        setMessage({ kind: 'error', text: errorMessage(error) });
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (readOnly) {
    return (
      <div className="ingest-form panel read-only-notice" role="note">
        <Eye size={16} aria-hidden="true" />
        <div>
          <strong>This is a read-only public demo</strong>
          <span>
            It shows a repository CodeAtlas has already analyzed: open it below to explore its code, symbols and dependency graph.
            To analyze your own repositories, run CodeAtlas locally.
          </span>
        </div>
      </div>
    );
  }

  return (
    <form className="ingest-form panel" onSubmit={submit} noValidate>
      <label htmlFor="repository-input">
        <strong>Ingest a public GitHub repository</strong>
        <span>Enter owner/name or a GitHub URL. CodeAtlas reads the default branch; it never runs repository code.</span>
      </label>
      <div className="ingest-row">
        <input
          id="repository-input"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="octocat/hello-world"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={message?.kind === 'error'}
          aria-describedby={message ? 'repository-input-message' : undefined}
        />
        <button type="submit" className="primary-button" disabled={submitting}>
          <Github size={16} aria-hidden="true" /> {submitting ? 'Queuing…' : 'Ingest'}
        </button>
      </div>
      {message ? (
        <p id="repository-input-message" className={`form-message ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      ) : null}
    </form>
  );
}
