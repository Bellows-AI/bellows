import { CHECKPOINT_STREAM, type ArtifactStore } from '../../db/artifact-store.js';
import { MAX_PAGE_BYTES, readPage } from '../../db/artifact-read.js';
import type { ReplayStartReaders } from '../../db/jobs/job-store-replays.js';

/**
 * The real readers behind a replay's start commit when the source recorded none (docs/jobs.md): the base sha in the
 * source root's earliest checkpoint header, then the merge-base of its pull request. A confirmed absence answers
 * null; a read that fails, times out or cannot be parsed throws `ReplayReadError`, which the route answers 503: an
 * unconfirmed read never becomes a `REPLAY_SOURCE_UNAVAILABLE` verdict.
 */
export class ReplayReadError extends Error {
    override readonly name = 'ReplayReadError';
}

const HEADER_MAX_PAGES = 4;
const REMOTE_REF_PREFIX = 'refs/remotes/origin/';

interface Prerequisite {
    ref: string;
    sha: string;
}

const isPrerequisite = (value: unknown): value is Prerequisite =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Prerequisite).ref === 'string' &&
    typeof (value as Prerequisite).sha === 'string';

/** Runs one read; anything it throws is inconclusive. */
async function unconfirmed<T>(read: () => Promise<T>): Promise<T> {
    try {
        return await read();
    } catch (e) {
        if (e instanceof ReplayReadError) throw e;
        throw new ReplayReadError('a replay start commit read failed', { cause: e });
    }
}

/** The first line of the earliest checkpoint stream of the root, or null when the index lists no checkpoint stream. */
async function headerLineOf(artifacts: ArtifactStore, rootJobId: string): Promise<string | null> {
    const streams = (await artifacts.streamsOfJob(rootJobId)).filter((s) => s.stream === CHECKPOINT_STREAM);
    if (streams.length === 0) return null;
    const first = streams.reduce((a, b) => (b.claimSeq < a.claimSeq ? b : a));
    let text = '';
    let cursor: string | undefined;
    for (let i = 0; i < HEADER_MAX_PAGES; i += 1) {
        const page = await readPage(artifacts, [first], { cursor, maxBytes: MAX_PAGE_BYTES, jobRemoved: false });
        if (page === 'bad_cursor') throw new ReplayReadError('the checkpoint read answered a bad cursor');
        for (const segment of page.segments) {
            if (segment.text === null) throw new ReplayReadError('a checkpoint chunk is gone');
            text += segment.text;
        }
        if (text.includes('\n')) return text.slice(0, text.indexOf('\n'));
        if (page.nextCursor === null) return text;
        cursor = page.nextCursor;
    }
    throw new ReplayReadError('the checkpoint header is longer than the read bound');
}

interface CheckpointHeader {
    base?: unknown;
    defaultBranch?: unknown;
    prerequisites?: unknown;
}

/** The checkpoint header line as an object that names its base and default branch fields; anything else is unconfirmed. */
function parseHeader(line: string): CheckpointHeader {
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch (e) {
        throw new ReplayReadError('the checkpoint header is not JSON', { cause: e });
    }
    if (typeof parsed !== 'object' || parsed === null)
        throw new ReplayReadError('the checkpoint header is not an object');
    const header = parsed as CheckpointHeader;
    if (!('base' in header) || !('defaultBranch' in header)) {
        throw new ReplayReadError('the checkpoint header names no base and no default branch field');
    }
    for (const field of [header.base, header.defaultBranch]) {
        if (field !== null && typeof field !== 'string')
            throw new ReplayReadError('the checkpoint header has a malformed branch field');
    }
    return header;
}

async function checkpointBaseOf(artifacts: ArtifactStore, rootJobId: string): Promise<string | null> {
    const line = await headerLineOf(artifacts, rootJobId);
    if (line === null) return null;
    const header = parseHeader(line);
    const base = typeof header.base === 'string' && header.base !== '' ? header.base : header.defaultBranch;
    if (typeof base !== 'string' || base === '') return null;
    if (!Array.isArray(header.prerequisites)) throw new ReplayReadError('the checkpoint header lists no prerequisites');
    if (!header.prerequisites.every(isPrerequisite))
        throw new ReplayReadError('the checkpoint header has a malformed prerequisite');
    const hit = header.prerequisites.find((p) => p.ref === `${REMOTE_REF_PREFIX}${base}`);
    return hit?.sha ?? null;
}

export function replayStartReaders(deps: {
    artifacts: ArtifactStore | undefined;
    prMergeBase: ((repo: string, number: number) => Promise<string | null>) | undefined;
}): ReplayStartReaders {
    return {
        checkpointBase: (rootJobId) =>
            unconfirmed(async () => {
                if (!deps.artifacts) throw new ReplayReadError('no artifact store to read the checkpoint from');
                return checkpointBaseOf(deps.artifacts, rootJobId);
            }),
        prMergeBase: (pr) =>
            unconfirmed(async () => {
                if (!deps.prMergeBase) throw new ReplayReadError('no GitHub access to read the merge base');
                return deps.prMergeBase(pr.repo, pr.number);
            }),
    };
}
