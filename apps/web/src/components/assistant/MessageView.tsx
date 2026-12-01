import { AlertTriangle, FileCode2, History } from 'lucide-react';
import { Link } from 'react-router';
import type { Citation, CitationCurrentStatus, ConversationMessage } from '../../api/types';
import { shortSha } from '../../lib/format';
import { splitCitations } from '../../lib/sse';

const CURRENT_STATUS: Record<CitationCurrentStatus, string | null> = {
  current: null,
  unchanged: 'unchanged in the latest analysis',
  changed: 'changed since this answer',
  missing: 'no longer available in the latest analysis',
};

const FAILURE_TEXT: Record<string, string> = {
  timeout: 'The answer timed out.',
  cancelled: 'The answer was stopped.',
  rate_limited: 'The AI provider is rate limiting requests.',
  interrupted: 'The answer was interrupted (the server restarted).',
};

const citationId = (messageId: string, ordinal: number) => `${messageId}-citation-${ordinal}`;

/** Answer text with numbered citation links. Text is always rendered as text, never HTML. */
export function MessageContent({ messageId, content, citations }: { messageId: string; content: string; citations: Citation[] }) {
  const byOrdinal = new Map(citations.map((citation) => [citation.ordinal, citation]));
  return (
    <p className="message-text">
      {splitCitations(content).map((segment, index) => {
        if (segment.type === 'text') return <span key={index}>{segment.text}</span>;
        const citation = byOrdinal.get(segment.ordinal);
        return citation ? (
          <a
            key={index}
            href={`#${citationId(messageId, segment.ordinal)}`}
            className="citation-marker"
            aria-label={`Citation ${segment.ordinal}: ${citation.path}, lines ${citation.startLine} to ${citation.endLine}`}
          >
            {segment.ordinal}
          </a>
        ) : (
          <span key={index} className="citation-marker pending" aria-hidden="true">
            {segment.ordinal}
          </span>
        );
      })}
    </p>
  );
}

export function CitationList({ messageId, citations, codeLink }: { messageId: string; citations: Citation[]; codeLink: (path: string, line: number) => string }) {
  if (citations.length === 0) return null;
  return (
    <ol className="citation-list" aria-label="Sources">
      {citations.map((citation) => {
        const note = citation.currentStatus ? CURRENT_STATUS[citation.currentStatus] : null;
        return (
          <li key={citation.ordinal} id={citationId(messageId, citation.ordinal)} className={`citation-card ${citation.currentStatus ?? 'current'}`}>
            <div className="citation-head">
              <span className="citation-number">{citation.ordinal}</span>
              <Link to={codeLink(citation.path, citation.startLine)} className="citation-path">
                <FileCode2 size={12} aria-hidden="true" /> {citation.path}:{citation.startLine}–{citation.endLine}
              </Link>
              {citation.kind === 'docs' ? <span className="tag muted">docs</span> : null}
              {note ? <span className={`tag ${citation.currentStatus === 'unchanged' ? 'muted' : 'cycle'}`}>{note}</span> : null}
              {citation.verified === false ? <span className="tag cycle">stored text failed verification</span> : null}
            </div>
            <details>
              <summary>{citation.currentStatus && citation.currentStatus !== 'current' ? 'Text as cited (original snapshot)' : 'Cited text'}</summary>
              <pre className="cited-text">
                <code>
                  {citation.citedText.split('\n').map((line, index) => (
                    <span key={index} className="source-line">
                      <span className="line-number" aria-hidden="true">{citation.startLine + index}</span>
                      <span className="line-text">{line}</span>
                      {'\n'}
                    </span>
                  ))}
                </code>
              </pre>
            </details>
          </li>
        );
      })}
    </ol>
  );
}

export function MessageView({
  message,
  latestCommit,
  codeLink,
}: {
  message: ConversationMessage;
  latestCommit: string | null;
  codeLink: (path: string, line: number) => string;
}) {
  if (message.role === 'user') {
    return (
      <article className="message user" aria-label="Your question">
        <p className="message-text">{message.content}</p>
      </article>
    );
  }

  const failed = message.status === 'failed' || message.status === 'cancelled';
  return (
    <article className={`message assistant ${message.status}`} aria-label="Answer">
      {message.commitSha ? (
        <p className="message-meta">
          Answered from commit <code>{shortSha(message.commitSha)}</code>
          {message.stale ? (
            <span className="tag cycle stale-tag">
              <History size={11} aria-hidden="true" /> re-analyzed since{latestCommit ? ` (now ${shortSha(latestCommit)})` : ''}
            </span>
          ) : null}
        </p>
      ) : null}
      {message.status === 'streaming' ? <p className="message-meta">This answer is still being generated.</p> : null}
      {message.status === 'insufficient_evidence' ? (
        <div className="notice compact insufficient" role="note">
          <AlertTriangle size={14} aria-hidden="true" />
          <p>{message.content}</p>
        </div>
      ) : (
        <MessageContent messageId={message.id} content={message.content} citations={message.citations} />
      )}
      {failed ? (
        <p className="status-error" role="note">
          {FAILURE_TEXT[message.errorCode ?? ''] ?? 'The answer failed.'} {message.content ? 'The partial answer above is incomplete and has no sources.' : ''}
        </p>
      ) : null}
      <CitationList messageId={message.id} citations={message.citations} codeLink={codeLink} />
    </article>
  );
}
