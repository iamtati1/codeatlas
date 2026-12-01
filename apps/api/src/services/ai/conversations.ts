import type { Pool, PoolClient } from 'pg';
import { withReadSnapshot } from '../../database/read-snapshot.js';
import { HttpError } from '../../http/errors.js';
import { getLatestSucceededRun } from '../code-intelligence-queries.js';
import { loadVerifiedSources } from '../retrieval/source.js';
import { sha256 } from '../retrieval/spans.js';
import type { CitationRecord } from './citations.js';

/**
 * Repository-scoped conversations, messages and citations (migration 005).
 *
 * Access: a conversation is visible only to its user, and only through its
 * repository, which that user must own. Everything else is a 404.
 *
 * Snapshot binding: each assistant message stores the analysis run it was
 * answered from; each citation stores its run, path, lines, exact text and
 * hashes. Reading a conversation never rewrites them: staleness is computed
 * against the current latest successful run and reported alongside.
 */

type Queryable = Pick<PoolClient, 'query'>;

export const MAX_CONVERSATION_TITLE = 120;
export const HISTORY_TURNS = 6;
export const HISTORY_CHARS_PER_TURN = 1_500;

export type MessageStatus = 'streaming' | 'complete' | 'insufficient_evidence' | 'failed' | 'cancelled';

export interface ConversationSummary {
    id: string;
    title: string;
    createdAt: Date;
    updatedAt: Date;
    messageCount: number;
}

export async function assertRepositoryOwner(db: Queryable, repositoryId: string, userId: string): Promise<void> {
    const result = await db.query('SELECT 1 FROM repositories WHERE id = $1 AND owner_user_id = $2', [repositoryId, userId]);
    if (result.rowCount === 0) throw new HttpError(404, 'repository_not_found', 'Repository not found.');
}

function toSummary(row: any): ConversationSummary {
    return { id: row.id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at, messageCount: Number(row.message_count ?? 0) };
}

export async function createConversation(db: Queryable, input: { userId: string; repositoryId: string; title?: string }): Promise<ConversationSummary> {
    await assertRepositoryOwner(db, input.repositoryId, input.userId);
    const title = input.title?.trim().slice(0, MAX_CONVERSATION_TITLE) || 'New conversation';
    const result = await db.query(
        `INSERT INTO conversations (user_id, repository_id, title) VALUES ($1, $2, $3)
         RETURNING id, title, created_at, updated_at, 0 AS message_count`,
        [input.userId, input.repositoryId, title]
    );
    return toSummary(result.rows[0]);
}

export async function listConversations(db: Queryable, input: { userId: string; repositoryId: string }): Promise<ConversationSummary[]> {
    await assertRepositoryOwner(db, input.repositoryId, input.userId);
    const result = await db.query(
        `
        SELECT c.id, c.title, c.created_at, c.updated_at,
               (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
        FROM conversations c
        WHERE c.repository_id = $1 AND c.user_id = $2
        ORDER BY c.updated_at DESC, c.id
        LIMIT 100
        `,
        [input.repositoryId, input.userId]
    );
    return result.rows.map(toSummary);
}

export async function getOwnedConversation(
    db: Queryable,
    input: { conversationId: string; userId: string; repositoryId: string }
): Promise<{ id: string; title: string }> {
    await assertRepositoryOwner(db, input.repositoryId, input.userId);
    const result = await db.query(
        'SELECT id, title FROM conversations WHERE id = $1 AND repository_id = $2 AND user_id = $3',
        [input.conversationId, input.repositoryId, input.userId]
    );
    if (result.rowCount === 0) throw new HttpError(404, 'conversation_not_found', 'Conversation not found.');
    return result.rows[0];
}

/** Recent completed turns, oldest first, with citation placeholders removed. */
export async function loadHistory(db: Queryable, conversationId: string): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
    const result = await db.query(
        `
        SELECT role, content FROM messages
        WHERE conversation_id = $1 AND status IN ('complete', 'insufficient_evidence') AND role IN ('user', 'assistant')
        ORDER BY created_at DESC, (role = 'assistant') DESC, id DESC
        LIMIT $2
        `,
        [conversationId, HISTORY_TURNS]
    );
    return result.rows
        .reverse()
        .map((row) => ({ role: row.role, content: row.content.replace(/\[\[cite:\d+\]\]/g, '').slice(0, HISTORY_CHARS_PER_TURN) }));
}

/**
 * Records the question and an in-progress answer pinned to `runId`, in one
 * transaction. A second concurrent question in the same conversation is
 * rejected with 409 (one streaming answer per conversation, enforced by a
 * unique index).
 */
export async function beginTurn(
    pool: Pool,
    input: { conversationId: string; question: string; runId: string; providerName: string | null }
): Promise<{ userMessageId: string; assistantMessageId: string }> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const user = await client.query(
            `INSERT INTO messages (conversation_id, role, content, analysis_run_id, status, completed_at)
             VALUES ($1, 'user', $2, $3, 'complete', now()) RETURNING id`,
            [input.conversationId, input.question, input.runId]
        );
        const assistant = await client.query(
            `INSERT INTO messages (conversation_id, role, content, analysis_run_id, status, model)
             VALUES ($1, 'assistant', '', $2, 'streaming', $3) RETURNING id`,
            [input.conversationId, input.runId, input.providerName]
        );
        await client.query(
            `UPDATE conversations
             SET updated_at = now(),
                 title = CASE WHEN title = 'New conversation' THEN left($2, ${MAX_CONVERSATION_TITLE}) ELSE title END
             WHERE id = $1`,
            [input.conversationId, input.question.replace(/\s+/g, ' ').trim()]
        );
        await client.query('COMMIT');
        return { userMessageId: user.rows[0].id, assistantMessageId: assistant.rows[0].id };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if ((error as { code?: string; constraint?: string }).constraint === 'messages_one_streaming_per_conversation') {
            throw new HttpError(409, 'answer_in_progress', 'An answer is already being generated in this conversation.');
        }
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Finalizes an in-progress answer exactly once: content, status and the
 * validated citations are written together. Returns false if the message
 * was already finalized (e.g. by restart recovery), in which case nothing
 * is written.
 */
export async function finishTurn(
    pool: Pool,
    input: {
        assistantMessageId: string;
        status: Exclude<MessageStatus, 'streaming'>;
        content: string;
        errorCode: string | null;
        citations: CitationRecord[];
        usage: Record<string, number> | null;
    }
): Promise<boolean> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const updated = await client.query(
            `UPDATE messages
             SET content = $2, status = $3, error_code = $4, token_usage = $5::jsonb, completed_at = now()
             WHERE id = $1 AND status = 'streaming'`,
            [input.assistantMessageId, input.content, input.status, input.errorCode, input.usage ? JSON.stringify(input.usage) : null]
        );
        if (updated.rowCount !== 1) {
            await client.query('ROLLBACK');
            return false;
        }
        if (input.citations.length > 0) {
            await client.query(
                `
                INSERT INTO message_citations (
                    message_id, ordinal, repository_id, analysis_run_id, repository_file_id, path, kind,
                    start_line, end_line, cited_text, cited_text_sha256, file_sha256
                )
                SELECT $1, c.ordinal, c.repository_id, c.analysis_run_id, c.repository_file_id, c.path, c.kind,
                       c.start_line, c.end_line, c.cited_text, c.cited_text_sha256, c.file_sha256
                FROM jsonb_to_recordset($2::jsonb) AS c(
                    ordinal int, repository_id uuid, analysis_run_id uuid, repository_file_id uuid, path text, kind text,
                    start_line int, end_line int, cited_text text, cited_text_sha256 text, file_sha256 text
                )
                `,
                [
                    input.assistantMessageId,
                    JSON.stringify(
                        input.citations.map((citation) => ({
                            ordinal: citation.ordinal,
                            repository_id: citation.repositoryId,
                            analysis_run_id: citation.analysisRunId,
                            repository_file_id: citation.repositoryFileId,
                            path: citation.path,
                            kind: citation.kind,
                            start_line: citation.startLine,
                            end_line: citation.endLine,
                            cited_text: citation.citedText,
                            cited_text_sha256: citation.citedTextSha256,
                            file_sha256: citation.fileSha256,
                        }))
                    ),
                ]
            );
        }
        await client.query('COMMIT');
        return true;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

/** At startup: answers left `streaming` by a stopped process are marked failed. */
export async function recoverInterruptedAnswers(pool: Pick<Pool, 'query'>): Promise<number> {
    const result = await pool.query(
        `UPDATE messages SET status = 'failed', error_code = 'interrupted', completed_at = now()
         WHERE status = 'streaming'`
    );
    return result.rowCount ?? 0;
}

// ---- reading a conversation -------------------------------------------------

export type CitationCurrentStatus = 'current' | 'unchanged' | 'changed' | 'missing';

export interface CitationView {
    ordinal: number;
    path: string;
    kind: 'code' | 'docs';
    startLine: number;
    endLine: number;
    citedText: string;
    citedTextSha256: string;
    analysisRunId: string;
    /** The stored text still matches its stored hash. */
    verified: boolean;
    /** How the cited lines compare with the latest successful snapshot. */
    currentStatus: CitationCurrentStatus;
}

export interface MessageView {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    status: MessageStatus;
    errorCode: string | null;
    analysisRunId: string | null;
    commitSha: string | null;
    /** Answered from a run other than the latest successful one. */
    stale: boolean;
    createdAt: Date;
    completedAt: Date | null;
    citations: CitationView[];
}

export async function loadConversationDetail(
    pool: Pool,
    input: { conversationId: string; userId: string; repositoryId: string }
) {
    return withReadSnapshot(pool, async (client) => {
        const conversation = await getOwnedConversation(client, input);
        const latest = await getLatestSucceededRun(client, input.repositoryId);

        const messages = await client.query(
            `
            SELECT m.id, m.role, m.content, m.status, m.error_code, m.analysis_run_id, m.created_at, m.completed_at, r.commit_sha
            FROM messages m
            LEFT JOIN analysis_runs r ON r.id = m.analysis_run_id
            WHERE m.conversation_id = $1 AND m.role IN ('user', 'assistant')
            -- A turn's question and answer share created_at (one transaction): question first.
            ORDER BY m.created_at, (m.role = 'assistant'), m.id
            `,
            [conversation.id]
        );
        const citations = await client.query(
            `
            SELECT c.message_id, c.ordinal, c.path, c.kind, c.start_line, c.end_line, c.cited_text, c.cited_text_sha256, c.analysis_run_id
            FROM message_citations c
            JOIN messages m ON m.id = c.message_id
            WHERE m.conversation_id = $1
            ORDER BY c.message_id, c.ordinal
            `,
            [conversation.id]
        );

        // Compare cited lines with the latest snapshot, reading each file once.
        const stalePaths = [
            ...new Set(citations.rows.filter((row) => row.analysis_run_id !== latest?.id).map((row) => row.path as string)),
        ];
        const currentLines = new Map<string, string[] | null>();
        if (latest && stalePaths.length > 0) {
            const files = await client.query('SELECT id, path FROM repository_files WHERE repository_id = $1 AND path = ANY ($2::text[])', [
                input.repositoryId,
                stalePaths,
            ]);
            const sources = await loadVerifiedSources(client, latest.id, files.rows.map((row) => row.id));
            for (const path of stalePaths) {
                const file = files.rows.find((row) => row.path === path);
                const source = file ? sources.get(file.id) : undefined;
                currentLines.set(path, source?.ok ? source.lines : null);
            }
        }

        const citationsByMessage = new Map<string, CitationView[]>();
        for (const row of citations.rows) {
            let currentStatus: CitationCurrentStatus = 'current';
            if (row.analysis_run_id !== latest?.id) {
                const lines = currentLines.get(row.path);
                if (!lines || row.end_line > lines.length) {
                    currentStatus = lines ? 'changed' : 'missing';
                } else {
                    const now = lines.slice(row.start_line - 1, row.end_line).join('\n');
                    currentStatus = sha256(now) === row.cited_text_sha256 ? 'unchanged' : 'changed';
                }
            }
            const list = citationsByMessage.get(row.message_id) ?? [];
            list.push({
                ordinal: row.ordinal,
                path: row.path,
                kind: row.kind,
                startLine: row.start_line,
                endLine: row.end_line,
                citedText: row.cited_text,
                citedTextSha256: row.cited_text_sha256,
                analysisRunId: row.analysis_run_id,
                verified: sha256(row.cited_text) === row.cited_text_sha256,
                currentStatus,
            });
            citationsByMessage.set(row.message_id, list);
        }

        const views: MessageView[] = messages.rows.map((row) => ({
            id: row.id,
            role: row.role,
            content: row.content,
            status: row.status,
            errorCode: row.error_code,
            analysisRunId: row.analysis_run_id,
            commitSha: row.commit_sha,
            stale: row.role === 'assistant' && row.analysis_run_id !== null && row.analysis_run_id !== latest?.id,
            createdAt: row.created_at,
            completedAt: row.completed_at,
            citations: citationsByMessage.get(row.id) ?? [],
        }));

        return {
            conversation: { id: conversation.id, title: conversation.title },
            latestSnapshot: latest ? { runId: latest.id, commitSha: latest.commitSha } : null,
            messages: views,
        };
    });
}

export async function loadMessageView(pool: Pool, input: { conversationId: string; userId: string; repositoryId: string; messageId: string }) {
    const detail = await loadConversationDetail(pool, input);
    return detail.messages.find((message) => message.id === input.messageId) ?? null;
}
