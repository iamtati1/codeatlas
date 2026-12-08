import { ArrowLeft, MessageSquarePlus, Send, ShieldCheck, Square } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, ApiError } from '../api/client';
import type { AiStatus, Citation, ConversationDetail, ConversationMessage, ConversationSummary } from '../api/types';
import { MessageContent, MessageView } from '../components/assistant/MessageView';
import { ExplorerError } from '../components/explorer/ExplorerError';
import { ExplorerLayout } from '../components/explorer/ExplorerLayout';
import { EmptyState, ErrorState, LoadingState, errorMessage } from '../components/states';
import { useDemoAccess } from '../lib/demo-access';
import { shortSha } from '../lib/format';

const EXAMPLES = ['How does authentication work in this repository?', 'Where is user registration handled?', 'Which files depend on this service?'];
const MAX_QUESTION = 2_000;

type Load<T> = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: T };

interface LiveAnswer {
  question: string;
  text: string;
  citations: Citation[];
  commitSha: string | null;
  error: string | null;
}

/**
 * `/repositories/:id/assistant?c=<conversationId>`. In the public read-only
 * demo, conversations are private to the owner and AI answers are off, so
 * visitors see what the assistant does instead; nothing is requested.
 */
export function RepositoryAssistantPage() {
  const { readOnly } = useDemoAccess();
  return readOnly ? <PublicDemoAssistant /> : <AssistantWorkspace />;
}

function PublicDemoAssistant() {
  const { repositoryId = '' } = useParams();
  return (
    <ExplorerLayout repositoryId={repositoryId}>
      {() => (
        <section className="assistant-public" aria-labelledby="assistant-public-title">
          <div className="notice ai-disabled" role="note">
            <ShieldCheck size={16} aria-hidden="true" />
            <div>
              <h2 id="assistant-public-title">AI answers are turned off in this public demo</h2>
              <p>
                CodeAtlas includes an AI assistant that answers questions from the repository’s own code. It first retrieves the
                relevant code itself, refuses when the evidence is too weak, and cites the exact files and lines it used, which the
                server checks. To keep anonymous visits from running up API costs, it is off here, and saved conversations are
                private to the owner.
              </p>
              <p>
                Everything else in this demo is live: browse the <Link to={`/repositories/${repositoryId}/code`}>code</Link>, search{' '}
                <Link to={`/repositories/${repositoryId}/symbols`}>symbols</Link>, and follow the{' '}
                <Link to={`/repositories/${repositoryId}/dependencies`}>dependency graph</Link>.
              </p>
            </div>
          </div>
        </section>
      )}
    </ExplorerLayout>
  );
}

/**
 * Repository Q&A. Answers are generated from the latest analysis, pinned to
 * it, and cite the exact source they used. With AI disabled, saved
 * conversations stay readable.
 */
function AssistantWorkspace() {
  const { repositoryId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const conversationId = searchParams.get('c');

  const [status, setStatus] = useState<Load<AiStatus>>({ state: 'loading' });
  const [conversations, setConversations] = useState<Load<ConversationSummary[]>>({ state: 'loading' });
  const [detail, setDetail] = useState<Load<ConversationDetail> | null>(null);
  const [draft, setDraft] = useState('');
  const [live, setLive] = useState<LiveAnswer | null>(null);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** Set while we navigate to a conversation we just created, so its stream is not cancelled. */
  const ownNavigationRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const base = `/repositories/${repositoryId}`;
  const codeLink = useCallback(
    (path: string, line: number) => `${base}/code?${new URLSearchParams({ file: path, line: String(line) }).toString()}`,
    [base]
  );

  const loadConversations = useCallback(() => {
    api
      .listConversations(repositoryId)
      .then(({ conversations: list }) => setConversations({ state: 'ready', data: list }))
      .catch((error: unknown) => setConversations({ state: 'error', error }));
  }, [repositoryId]);

  const loadDetail = useCallback(
    (id: string) =>
      api
        .getConversation(repositoryId, id)
        .then((data) => setDetail({ state: 'ready', data }))
        .catch((error: unknown) => setDetail({ state: 'error', error })),
    [repositoryId]
  );

  useEffect(() => {
    api
      .getAiStatus()
      .then((data) => setStatus({ state: 'ready', data }))
      .catch((error: unknown) => setStatus({ state: 'error', error }));
    loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (conversationId && ownNavigationRef.current === conversationId) {
      // Our own navigation to a conversation created for the question being streamed.
      ownNavigationRef.current = null;
      return;
    }
    abortRef.current?.abort();
    setLive(null);
    setSubmitError(null);
    if (conversationId) {
      setDetail({ state: 'loading' });
      void loadDetail(conversationId);
    } else {
      setDetail(null);
    }
  }, [conversationId, loadDetail]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const aiEnabled = status.state === 'ready' && status.data.enabled;
  const streaming = live !== null && live.error === null && abortRef.current !== null;

  async function ask(question: string) {
    const content = question.trim();
    if (!content || streaming || !aiEnabled) return;
    setSubmitError(null);

    let targetId = conversationId;
    if (!targetId) {
      try {
        targetId = (await api.createConversation(repositoryId)).conversation.id;
      } catch (error) {
        setSubmitError(error);
        return;
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setDraft('');
    setLive({ question: content, text: '', citations: [], commitSha: null, error: null });
    if (targetId !== conversationId) {
      // Keep the live answer while the URL changes to the new conversation.
      ownNavigationRef.current = targetId;
      navigate(`${base}/assistant?c=${encodeURIComponent(targetId)}`, { replace: false });
    }

    try {
      await api.askQuestion(repositoryId, targetId, content, {
        signal: controller.signal,
        onEvent: (event) => {
          setLive((current) => {
            if (!current) return current;
            switch (event.event) {
              case 'start':
                return { ...current, commitSha: event.data.snapshot.commitSha };
              case 'delta':
                return { ...current, text: current.text + event.data.text };
              case 'citations':
                return { ...current, citations: event.data.citations };
              case 'done':
                return { ...current, text: event.data.content };
              case 'error':
                return { ...current, error: event.data.message };
              default:
                return current;
            }
          });
        },
      });
    } catch (error) {
      if ((error as { name?: string }).name !== 'AbortError') setSubmitError(error);
    } finally {
      abortRef.current = null;
      setLive(null);
      loadConversations();
      await loadDetail(targetId);
      inputRef.current?.focus();
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void ask(draft);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void ask(draft);
    }
  }

  const messages: ConversationMessage[] = detail?.state === 'ready' ? detail.data.messages : [];
  const latestCommit = detail?.state === 'ready' ? detail.data.latestSnapshot?.commitSha ?? null : null;

  return (
    <ExplorerLayout repositoryId={repositoryId}>
      {() => (
        <div className={`assistant-layout ${conversationId ? 'has-conversation' : ''}`}>
          <aside className="assistant-sidebar" aria-label="Conversations">
            <Link to={`${base}/assistant`} className="quiet-button new-conversation">
              <MessageSquarePlus size={14} aria-hidden="true" /> New conversation
            </Link>
            {conversations.state === 'loading' ? <LoadingState label="Loading conversations…" /> : null}
            {conversations.state === 'error' ? <ExplorerError error={conversations.error} repositoryId={repositoryId} onRetry={loadConversations} /> : null}
            {conversations.state === 'ready' ? (
              conversations.data.length === 0 ? (
                <p className="explorer-hint">No conversations yet.</p>
              ) : (
                <ul className="conversation-list">
                  {conversations.data.map((conversation) => (
                    <li key={conversation.id}>
                      <Link
                        to={`${base}/assistant?c=${encodeURIComponent(conversation.id)}`}
                        aria-current={conversation.id === conversationId ? 'page' : undefined}
                        className={conversation.id === conversationId ? 'selected' : undefined}
                      >
                        {conversation.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              )
            ) : null}
          </aside>

          <section className="assistant-pane" aria-label="Conversation">
            {conversationId ? (
              <Link to={`${base}/assistant`} className="inline-link back-to-conversations">
                <ArrowLeft size={14} aria-hidden="true" /> All conversations
              </Link>
            ) : null}

            {status.state === 'ready' && !status.data.enabled ? (
              <div className="notice compact ai-disabled" role="note">
                <ShieldCheck size={16} aria-hidden="true" />
                <p>
                  <strong>AI answers are off.</strong> {status.data.message ?? 'No AI provider is configured.'} Saved conversations can still be read.
                </p>
              </div>
            ) : null}
            {status.state === 'error' ? <ErrorState error={status.error} /> : null}

            {detail?.state === 'loading' ? <LoadingState label="Loading conversation…" /> : null}
            {detail?.state === 'error' ? <ExplorerError error={detail.error} repositoryId={repositoryId} /> : null}

            {!conversationId && !live ? (
              <EmptyState title="Ask about this repository">
                Answers come from the latest analysis and cite the exact files and lines they use. The assistant only reads code: it never runs it or changes anything.
                {aiEnabled ? (
                  <span className="example-questions">
                    {EXAMPLES.map((example) => (
                      <button key={example} type="button" className="quiet-button" onClick={() => setDraft(example)}>
                        {example}
                      </button>
                    ))}
                  </span>
                ) : null}
              </EmptyState>
            ) : null}

            <div className="message-log" role="log" aria-label="Messages" aria-live="polite" aria-relevant="additions">
              {messages.map((message) => (
                <MessageView key={message.id} message={message} latestCommit={latestCommit} codeLink={codeLink} />
              ))}
              {live ? (
                <>
                  <article className="message user" aria-label="Your question">
                    <p className="message-text">{live.question}</p>
                  </article>
                  <article className="message assistant streaming" aria-label="Answer in progress" aria-busy={live.error === null}>
                    {live.commitSha ? (
                      <p className="message-meta">
                        Answering from commit <code>{shortSha(live.commitSha)}</code>
                      </p>
                    ) : (
                      <p className="message-meta">Searching the repository…</p>
                    )}
                    <MessageContent messageId="live" content={live.text} citations={live.citations} />
                    {live.error ? <p className="status-error" role="alert">{live.error}</p> : null}
                  </article>
                </>
              ) : null}
            </div>

            {submitError ? (
              <p className="form-message error" role="alert">
                {submitError instanceof ApiError && submitError.code === 'answer_in_progress'
                  ? 'An answer is already being generated in this conversation.'
                  : errorMessage(submitError)}
              </p>
            ) : null}

            <form className="composer" onSubmit={onSubmit}>
              <label htmlFor="assistant-question" className="visually-hidden">
                Ask about this repository
              </label>
              <textarea
                id="assistant-question"
                ref={inputRef}
                value={draft}
                maxLength={MAX_QUESTION}
                rows={2}
                placeholder={aiEnabled ? 'Ask about this repository… (Enter to send, Shift+Enter for a new line)' : 'AI answers are off'}
                disabled={!aiEnabled}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={onKeyDown}
              />
              {streaming ? (
                <button type="button" className="quiet-button" onClick={() => abortRef.current?.abort()}>
                  <Square size={13} aria-hidden="true" /> Stop
                </button>
              ) : (
                <button type="submit" className="primary-button" disabled={!aiEnabled || !draft.trim()}>
                  <Send size={14} aria-hidden="true" /> Ask
                </button>
              )}
            </form>
          </section>
        </div>
      )}
    </ExplorerLayout>
  );
}
