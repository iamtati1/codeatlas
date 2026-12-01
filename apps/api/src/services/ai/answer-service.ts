import type { Pool } from 'pg';
import { withReadSnapshot } from '../../database/read-snapshot.js';
import { HttpError } from '../../http/errors.js';
import { resolveExplorerContext, type Snapshot } from '../explorer-queries.js';
import { retrieveEvidence, type RetrievalResult } from '../retrieval/retrieve.js';
import {
    assignMarkerIds,
    createCitationStream,
    randomMarkerId,
    removeRejectedPlaceholders,
    validateCitations,
    type CitationRecord,
} from './citations.js';
import { beginTurn, finishTurn, getOwnedConversation, loadHistory } from './conversations.js';
import { normalizeProviderError, type AiRuntime, type AnswerRequest } from './provider.js';

/**
 * Repository Q&A: deterministic retrieval, then (only when the evidence is
 * sufficient) the provider, then server-side citation validation.
 *
 * `prepareAnswer` and `beginAnswer` do everything that can fail with an
 * ordinary HTTP error (ownership, no analysis, retrieval, an answer already
 * in progress) before any response is streamed. `streamAnswer` then streams
 * events and finalizes the answer exactly once. No database connection is held while the provider
 * streams.
 */

export const RETRIEVAL_STATEMENT_TIMEOUT_MS = 5_000;

export interface PreparedAnswer {
    repositoryId: string;
    conversationId: string;
    question: string;
    snapshot: Snapshot;
    retrieval: RetrievalResult;
    history: AnswerRequest['history'];
}

export async function prepareAnswer(
    pool: Pool,
    input: { userId: string; repositoryId: string; conversationId: string; question: string }
): Promise<PreparedAnswer> {
    const question = input.question.trim();
    if (!question) throw new HttpError(400, 'invalid_request', 'The question is empty.');

    return withReadSnapshot(pool, async (client) => {
        await client.query(`SET LOCAL statement_timeout = ${RETRIEVAL_STATEMENT_TIMEOUT_MS}`);
        await getOwnedConversation(client, input);
        // Pins the answer to the latest successful run (404 not_analyzed if none).
        const context = await resolveExplorerContext(client, input.repositoryId, input.userId);
        const retrieval = await retrieveEvidence(client, context, question);
        const history = await loadHistory(client, input.conversationId);
        return { repositoryId: input.repositoryId, conversationId: input.conversationId, question, snapshot: context.snapshot, retrieval, history };
    }).catch((error: unknown) => {
        if ((error as { code?: string }).code === '57014') {
            throw new HttpError(503, 'retrieval_timeout', 'Searching the repository took too long. Try a more specific question.');
        }
        throw error;
    });
}

export interface StreamedCitation {
    ordinal: number;
    path: string;
    kind: 'code' | 'docs';
    startLine: number;
    endLine: number;
    citedText: string;
    citedTextSha256: string;
    analysisRunId: string;
}

export interface AnswerEventSink {
    start(data: { conversationId: string; userMessageId: string; assistantMessageId: string; snapshot: Snapshot; evidenceCount: number }): void;
    delta(text: string): void;
    citations(citations: StreamedCitation[]): void;
    done(data: { assistantMessageId: string; status: string; content: string; rejectedCitations: number }): void;
    error(data: { code: string; message: string }): void;
}

export interface StreamOptions {
    /** Aborted when the client disconnects. */
    signal: AbortSignal;
    nextMarkerId?: () => string;
    log?: Pick<Console, 'error'>;
}

const toStreamed = (record: CitationRecord): StreamedCitation => ({
    ordinal: record.ordinal,
    path: record.path,
    kind: record.kind,
    startLine: record.startLine,
    endLine: record.endLine,
    citedText: record.citedText,
    citedTextSha256: record.citedTextSha256,
    analysisRunId: record.analysisRunId,
});

export interface AnswerTurn {
    userMessageId: string;
    assistantMessageId: string;
}

/** Records the question and an in-progress answer (409 if one is already streaming). */
export function beginAnswer(pool: Pool, ai: AiRuntime, prepared: PreparedAnswer): Promise<AnswerTurn> {
    return beginTurn(pool, {
        conversationId: prepared.conversationId,
        question: prepared.question,
        runId: prepared.snapshot.runId,
        providerName: prepared.retrieval.sufficiency.sufficient ? ai.provider.name : null,
    });
}

export async function streamAnswer(
    pool: Pool,
    ai: AiRuntime,
    prepared: PreparedAnswer,
    turn: AnswerTurn,
    sink: AnswerEventSink,
    options: StreamOptions
): Promise<void> {
    const { userMessageId, assistantMessageId } = turn;
    sink.start({
        conversationId: prepared.conversationId,
        userMessageId,
        assistantMessageId,
        snapshot: prepared.snapshot,
        evidenceCount: prepared.retrieval.evidence.length,
    });

    // Insufficient evidence: explain, and never call the provider.
    if (!prepared.retrieval.sufficiency.sufficient) {
        const content = `I couldn't find enough evidence in this snapshot to answer. ${prepared.retrieval.sufficiency.reason}`;
        sink.delta(content);
        await finishTurn(pool, { assistantMessageId, status: 'insufficient_evidence', content, errorCode: null, citations: [], usage: null });
        sink.done({ assistantMessageId, status: 'insufficient_evidence', content, rejectedCitations: 0 });
        return;
    }

    const evidence = assignMarkerIds(prepared.retrieval.evidence, options.nextMarkerId ?? randomMarkerId);
    const stream = createCitationStream(new Set(evidence.map((item) => item.markerId)));
    const request: AnswerRequest = {
        question: prepared.question,
        evidence: evidence.map((item) => ({
            id: item.markerId,
            path: item.path,
            startLine: item.startLine,
            endLine: item.endLine,
            kind: item.kind,
            text: item.text,
        })),
        history: prepared.history,
    };

    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(ai.timeoutMs)]);
    let content = '';
    let usage: Record<string, number> | null = null;

    try {
        for await (const event of ai.provider.stream(request, { signal })) {
            if (signal.aborted) throw signal.reason;
            if (event.type === 'text') {
                const text = stream.push(event.text);
                if (text) {
                    content += text;
                    sink.delta(text);
                }
            } else {
                usage = {
                    ...(event.inputTokens !== undefined ? { inputTokens: event.inputTokens } : {}),
                    ...(event.outputTokens !== undefined ? { outputTokens: event.outputTokens } : {}),
                };
            }
        }
        if (signal.aborted) throw signal.reason;
        const tail = stream.flush();
        if (tail) {
            content += tail;
            sink.delta(tail);
        }
    } catch (error) {
        const failure = normalizeProviderError(error, signal);
        const status = failure.code === 'cancelled' ? 'cancelled' : 'failed';
        // A partial answer is kept for reference but never marked complete,
        // and it carries no citations.
        await finishTurn(pool, { assistantMessageId, status, content: removeRejectedPlaceholders(content, new Set()), errorCode: failure.code, citations: [], usage }).catch(
            (persistError: unknown) => options.log?.error('Failed to record a failed answer:', persistError instanceof Error ? persistError.message : 'unknown error')
        );
        if (!options.signal.aborted) sink.error({ code: failure.code, message: failure.message });
        return;
    }

    const validation = validateCitations(stream.order, evidence, { repositoryId: prepared.repositoryId, analysisRunId: prepared.snapshot.runId });
    const kept = new Set(validation.records.map((record) => record.ordinal));
    const finalContent = removeRejectedPlaceholders(content, kept);

    const finished = await finishTurn(pool, {
        assistantMessageId,
        status: 'complete',
        content: finalContent,
        errorCode: null,
        citations: validation.records,
        usage,
    });
    if (!finished) {
        sink.error({ code: 'interrupted', message: 'The answer could not be saved.' });
        return;
    }
    sink.citations(validation.records.map(toStreamed));
    sink.done({ assistantMessageId, status: 'complete', content: finalContent, rejectedCitations: validation.rejected.length });
}
