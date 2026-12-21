/** The replay routes (docs/api.md) over `send`; the shapes are copied, since the CLI imports nothing of the board's. */
import { CONTENT_TYPE_HEADER, JSON_CONTENT_TYPE } from './http.js';

export interface ReplayOverrides {
    executor?: string | undefined;
    model?: string | undefined;
    prompt?: string | undefined;
    skills?: string[] | undefined;
}

export interface ReplayRow {
    id: string;
    sourceId: string | null;
    status: string;
    executor: string | null;
    model: string | null;
    overrides: ReplayOverrides;
    startRevision: string | null;
    startExact: boolean;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    wallClockMs: number | null;
    agentTurns: number | null;
}

export interface ReplayTokens {
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheCreation: number | null;
}

export interface ReplaySide {
    jobId: string;
    status: string;
    wallClockMs: number | null;
    agentTurns: number | null;
    tokens: ReplayTokens | null;
    tokenState: 'measured' | 'unmeasured' | 'unavailable';
    gates: { name: string; status: string }[];
    prUrl: string | null;
    environment: { imageId: string | null; gateConfig: { sha256: string; text: string } | null };
}

export interface ReplayVerdict {
    verifier: string;
    status: 'pending' | 'equivalent' | 'diverged' | 'inconclusive';
    summary: string;
    detailsUrl: string | null;
    reportedBy: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface ReplayView {
    replay: ReplayRow;
    comparison: {
        replay: ReplaySide;
        source: ReplaySide | null;
        diff: { files: number; insertions: number; deletions: number } | null;
    };
    verdicts: ReplayVerdict[];
}

export interface ReplayCreated {
    id: string;
    status: string;
    approximate: boolean;
}

export interface ReplayRoutes {
    createReplay(
        input: { source: string; executorScope?: 'user' | 'org' | undefined } & ReplayOverrides
    ): Promise<ReplayCreated>;
    listReplays(filters: { source?: string | undefined; limit?: number | undefined }): Promise<ReplayRow[]>;
    showReplay(id: string): Promise<ReplayView>;
}

export function replayRoutes(
    send: (path: string, init: RequestInit) => Promise<unknown>,
    authHeaders: () => Record<string, string>
): ReplayRoutes {
    return {
        async createReplay(input) {
            return (await send('/api/replays', {
                method: 'POST',
                headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE },
                body: JSON.stringify(input),
            })) as ReplayCreated;
        },
        async listReplays(filters) {
            const params = new URLSearchParams();
            if (filters.source !== undefined) params.set('source', filters.source);
            if (filters.limit !== undefined) params.set('limit', String(filters.limit));
            const query = params.toString();
            const payload = (await send(`/api/replays${query ? `?${query}` : ''}`, {
                headers: authHeaders(),
            })) as { replays: ReplayRow[] };
            return payload.replays;
        },
        async showReplay(id) {
            return (await send(`/api/replays/${encodeURIComponent(id)}`, {
                headers: authHeaders(),
            })) as ReplayView;
        },
    };
}
