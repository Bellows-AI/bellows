import type { GateActivity, PrActivity } from './activity-types.js';
import { agentRoutes } from './agent.js';
import type { AgentRoutes } from './agent.js';
import { batchRoutes } from './batch.js';
import type { BatchRoutes } from './batch.js';
import { operatorRoutes } from './operator-routes.js';
import type { OperatorRoutes } from './operator-routes.js';
import { attachRoutes, type FollowUpExtras } from './attach.js';
import { preflightRoutes, type Preflight, type PreflightSelection } from './diagnostics.js';
import { CONTENT_TYPE_HEADER, IDEMPOTENCY_KEY_HEADER, IDEMPOTENCY_REPLAYED_HEADER, JSON_CONTENT_TYPE } from './http.js';
import {
    BoardError,
    createTransport,
    DEFAULT_READ_RETRIES,
    DEFAULT_REQUEST_TIMEOUT_MS,
    MALFORMED_RESPONSE_CODE,
    realClock,
} from './transport.js';
import type { BoardClock } from './transport.js';
import type { TaskUsage, Tokens, UsageBlock } from './usage-types.js';
import type { WorkspaceView } from './workspace-view.js';

/**
 * The board client for the person routes the CLI speaks to: the two reads
 * (`GET /api/jobs`, `GET /api/jobs/:id[/thread]`, the second doubling as the settle long-poll)
 * and the writes (`POST /api/jobs`, `PATCH /api/jobs/:id` and the `follow-up`, `retry`, `stop`,
 * `done`, `reopen` and `remove` actions on a job). A plain HTTP client that depends on nothing,
 * core included — the driver's rule and its reason apply word for word: this is a client of an
 * HTTP board, and importing the server's types would hand a process that needs only `fetch` the
 * whole server dependency tree, plus a build order.
 *
 * The credential is `Authorization: Bearer fat_…` — a personal access token minted from the
 * settings page (docs/auth.md), which acts as its user through the same join a session uses, so
 * `POST /api/jobs` keeps a real `created_by`. An `oat_` org token also authenticates, but only
 * the two reads: a write answers 403 with the board's own message, which is surfaced as-is.
 */

/**
 * The 201 body of a create: the new id and its initial status. `replayed` is not in the body — it
 * is read off the board's `Idempotency-Replayed` header, and true only when the board recognized
 * the write's key and answered the task an earlier attempt already made.
 */
export interface JobCreated {
    id: string;
    status: string;
    replayed?: boolean;
}

/**
 * The fields of a job row the CLI renders. A display client's view of the board's job record —
 * the server owns the full shape; anything added there renders as "not shown" rather than
 * breaking this cast. Every nullable field is rendered with a `-` fallback.
 */
export interface BoardJobRecord {
    id: string;
    /** The task's root run — every member of a follow-up chain carries the same one. */
    rootJobId: string;
    command: string;
    status: string;
    /** The open workflow wait's reason on a parked thread, else null. */
    waitReason: string | null;
    author: { login: string } | null;
    repo: string | null;
    executor: string | null;
    /** The scope `executor` names (issue 391), as the board's read model normalizes it. */
    executorScope?: string | null;
    /** The task's base branch; null is the repo's default branch. */
    baseBranch?: string | null;
    /** The task's stored execution mode (issue 543): `objective`, or `workflow`. */
    mode: string;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    sessionId: string | null;
    exitCode: number | null;
    failureKind: string | null;
    /** Beside a `gate`, `publish` or `helper` kind: what caused it, which batch recovery decides on. */
    failureCause: string | null;
    summary: string | null;
    gates: readonly { name: string; status: string; exitCode?: number | null; output?: string | null }[] | null;
    output: string | null;
    /** Since when the thread has been parked on its open workflow wait, else null. */
    waitingSince?: string | null;
    /** Why a queued, never-started task is held by its executor's provider (its own field, not a workflow wait), else null. */
    providerHold?: { reason: string; message: string } | null;
    /** Why the thread's last wait ended, else null. */
    waitTerminalReason?: string | null;
    /** The thread's recorded PR, else null — shared by every member of the thread. */
    publication?: {
        repo: string;
        prNumber: number;
        prUrl: string;
        headBranch: string;
        baseBranch: string;
    } | null;
    /** The questions this run's agent asked, oldest first; a list row or an older board has none. */
    questions?: readonly QuestionRecord[];
}

/**
 * The run-activity read: the run's usage, its token and edit figures per bucket of the run's span, and
 * the canonical task (reviews included) the run belongs to. A bucket's token type is null when the run
 * never measured it; `task` is null when no evidence names the task.
 */
export interface JobActivity {
    jobId: string;
    sessionId: string | null;
    from: string | null;
    to: string | null;
    bucketMs: number | null;
    buckets: readonly { start: string; tokens: Tokens; edits: number | null }[];
    usage: UsageBlock;
    task: TaskUsage | null;
    /** This run's gate and PR activity, and the same over every run of the task. */
    gates: GateActivity;
    prs: PrActivity;
    taskActivity: { gates: GateActivity; prs: PrActivity };
}

/**
 * One stream of a run's artifacts (`GET /api/jobs/:id/artifacts`). `state` is the stream's whole
 * condition: `complete`, `partial`, `truncated` (the producer hit a cap), or `deleted` (the task or
 * its objects are gone); `terminalCause` says why it is not complete.
 */
export interface ArtifactStream {
    attempt: number;
    executor: string;
    session: string;
    stream: string;
    state: 'complete' | 'partial' | 'truncated' | 'deleted';
    terminalCause: string | null;
    chunks: number;
    bytes: number;
    producer: string | null;
    startedAt: string | null;
    finishedAt: string | null;
}

/** One chunk of a read; `text` is null for a deleted chunk, and `gapBefore` counts bytes the index shows missing before it. */
export interface ArtifactSegment {
    attempt: number;
    executor: string;
    session: string;
    stream: string;
    offset: number;
    length: number;
    gapBefore: number;
    state: 'ok' | 'deleted';
    text: string | null;
}

/** One page of a read; `nextCursor` is null at the end of the selected streams. */
export interface ArtifactPage {
    jobId: string;
    streams: readonly ArtifactStream[];
    segments: readonly ArtifactSegment[];
    nextCursor: string | null;
}

/** The selection and paging of an artifact read, each omitted when not given. */
export interface ArtifactFilters {
    stream?: string | undefined;
    attempt?: number | undefined;
    session?: string | undefined;
    executor?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
}

/** One option of an asked question. */
export interface QuestionOption {
    label: string;
    description?: string;
}

/** One prompt of a question: its text is the key its answer is submitted under. */
export interface AskedPrompt {
    question: string;
    header: string;
    multiSelect: boolean;
    options: readonly QuestionOption[];
}

/**
 * One AskUserQuestion call of one run, as the board's read model serves it. `answerable` is the
 * board's own verdict on whether an answer would land now; the answer route stays the arbiter.
 */
export interface QuestionRecord {
    id: string;
    attempt: number;
    questions: readonly AskedPrompt[];
    status: string;
    answerable: boolean;
    answers: Record<string, string> | null;
    answeredBy: { login: string } | null;
    askedAt: string;
    answeredAt: string | null;
}

/**
 * The 200/202 body of a stop. A queued row, or a running one whose lease already expired, is
 * settled `stopped` on the spot; a running row under a live lease is only STAMPED — the worker
 * settles it at its next heartbeat — and that answer carries `cancelRequestedAt` instead.
 */
export interface JobStopped {
    id: string;
    status: string;
    cancelRequestedAt?: string | null;
}

/** The 200 body of a done: the run's own verdict is untouched, and `doneAt` is the user's. */
export interface JobDone {
    id: string;
    status: string;
    doneAt: string | null;
}

/**
 * A forced done on a live batch's thread: its batch task is `cancelled` (or `kept` its outcome when
 * already accepted or its batch ended first), the PR it opened is left open, and `doneAt` is null
 * (a 202) while the stopped run is still settling.
 */
export interface BatchThreadClosed {
    id: string;
    batch: string;
    task: string;
    outcome: 'cancelled' | 'kept';
    pr: string | null;
    doneAt: string | null;
}

/** The 200 body of a queued-command edit: the same run, still queued, with its new command. */
export interface JobEdited {
    id: string;
    status: string;
    command: string;
}

/** The 200 body of a reopen: the done stamp is cleared, so the task takes a follow-up again. */
export interface JobReopened {
    id: string;
    reopened: boolean;
}

/** The 200 body of an archive or an unarchive: `archived` is where the task now stands. */
export interface JobArchived {
    id: string;
    archived: boolean;
}

/**
 * The statuses a run never leaves. `done` is not among them — it is a person's verdict on a
 * finished task, orthogonal to how the run ended (docs/jobs.md), and a task can be marked done
 * only once its last run already reached one of these.
 */
export const TERMINAL_STATUSES: readonly string[] = ['succeeded', 'failed', 'dead', 'stopped'];

export function isTerminal(status: string): boolean {
    return TERMINAL_STATUSES.includes(status);
}

/**
 * Why a settle long-poll returned — the board's own answer, copied from the server's
 * `SettleResult`: the chain head is terminal, an open workflow wait has the thread parked, the
 * running head has an unanswered agent question, or the hold elapsed with the thread still moving. Nothing here is inferred from how long a poll took.
 */
export const WAIT_RESULTS = ['terminal', 'parked', 'question', 'timeout'] as const;
export type WaitResult = (typeof WAIT_RESULTS)[number];

/**
 * The body of a settle long-poll: the result, the thread's identity (`rootJobId` the task,
 * `headJobId` its newest run — the one whose verdict `headStatus` is), and the requested run's
 * own row. The requested id need not be the head.
 */
export interface JobWait {
    result: WaitResult;
    rootJobId: string;
    headJobId: string;
    headStatus: string;
    waitReason: string | null;
    /** The pending question's id when the result is `question`, else null. */
    questionId?: string | null;
    job: BoardJobRecord;
}

/** The board's task states and sorts, copied from `GET /api/tasks` — the CLI imports nothing from the server. */
export const TASK_STATES = ['attention', 'running', 'review', 'past', 'archived'] as const;
export const TASK_SORTS = ['newest', 'oldest'] as const;

/**
 * One logical task of `GET /api/tasks`. `id` is the task (its root run); `headRunId` is the one
 * run `status` and `activity` describe — every other run of the thread is history.
 */
export interface BoardTaskSummary {
    id: string;
    headRunId: string;
    command: string;
    status: string;
    doneAt: string | null;
    repo: string | null;
    executor: string | null;
    author: { login: string } | null;
    waitReason: string | null;
    needsAnswer: boolean;
    createdAt: string;
    activityAt: string;
}

/** The slice of the task list answer the CLI shows: the page and its query-bound cursor. */
export interface BoardTaskPage {
    items: BoardTaskSummary[];
    nextCursor: string | null;
}

export interface BoardClient extends BatchRoutes, OperatorRoutes, AgentRoutes {
    createJob(input: {
        command: string;
        repo?: string | undefined;
        executor?: string | undefined;
        /** The scope `executor` names (issue 391); absent lets the board default to personal. */
        executorScope?: 'user' | 'org' | undefined;
        /** The branch the task is based on; absent lets the board use the repo's default branch. */
        baseBranch?: string | undefined;
        /** The task's own title, sent verbatim: the board normalizes it. Absent leaves the derived title. */
        title?: string | undefined;
        /** The model the agent runs, over the executor's; absent sends none. */
        model?: string | undefined;
        /** The skills the task selects; absent selects none. */
        skills?: string[] | undefined;
        /** Names this logical attempt; a repeat under the same key never makes a second task. */
        idempotencyKey?: string | undefined;
        /** The managed connections the task selects; the board authorizes each against the author. */
        connections?: string[] | undefined;
        /** The uploaded files the request carries, by id; absent carries none. */
        attachments?: string[] | undefined;
    }): Promise<JobCreated>;
    listJobs(filters: {
        status?: string | undefined;
        limit?: number | undefined;
        repo?: string | undefined;
    }): Promise<BoardJobRecord[]>;
    /** One page of logical tasks (`GET /api/tasks`); `cursor` is only valid under the query that minted it. */
    listTasks(filters: {
        state?: string | undefined;
        q?: string | undefined;
        author?: string | undefined;
        repo?: string | undefined;
        sort?: string | undefined;
        limit?: number | undefined;
        cursor?: string | undefined;
    }): Promise<BoardTaskPage>;
    getJob(id: string): Promise<BoardJobRecord>;
    /**
     * One settle long-poll: the board holds the read until the thread's chain head is terminal, an
     * open workflow wait parks it, or `timeoutSeconds` elapses, and says which in `result`. Only a
     * `timeout` is worth re-issuing.
     */
    waitForJob(id: string, timeoutSeconds: number): Promise<JobWait>;
    thread(id: string): Promise<BoardJobRecord[]>;
    activity(id: string): Promise<JobActivity>;
    /** The run's streams across attempts and sessions, each with its state. */
    artifactStreams(
        id: string,
        filters: ArtifactFilters
    ): Promise<{ jobId: string; streams: readonly ArtifactStream[] }>;
    /** One page of the selected streams' text, in attempt, session, stream and offset order. */
    readArtifacts(id: string, filters: ArtifactFilters): Promise<ArtifactPage>;
    followUp(id: string, command: string, key?: string, extras?: FollowUpExtras): Promise<JobCreated>;
    /** Uploads one file as a draft; the key makes a repeat answer the first attempt's id. */
    uploadAttachment(input: { name: string; bytes: Uint8Array; idempotencyKey: string }): Promise<{ id: string }>;
    /** Re-runs the thread head's own command as a fresh attempt; the board takes nothing from a body. */
    retry(id: string, idempotencyKey?: string): Promise<JobCreated>;
    /** Replaces a queued run's command in place; the board refuses anything else and any non-author. */
    editJob(id: string, command: string): Promise<JobEdited>;
    stopJob(id: string): Promise<JobStopped>;
    reopenJob(id: string): Promise<JobReopened>;
    /** `force` also closes a live batch's thread, cancelling its batch task. */
    markDone(id: string, force?: boolean): Promise<JobDone | BatchThreadClosed>;
    archiveJob(id: string): Promise<JobArchived>;
    unarchiveJob(id: string): Promise<JobArchived>;
    /**
     * A member's answer to one pending question of run `id` (`questionId` is the agent's tool-use
     * id), keyed by question text. Never replayed: a repeat is the board's 409 `QUESTION_ANSWERED`.
     */
    answerQuestion(id: string, questionId: string, answers: Record<string, string>): Promise<QuestionRecord>;
    /** The board's advisory checks of a create's selection (`POST /api/jobs/preflight`) — writes nothing. */
    preflight(selection: PreflightSelection): Promise<Preflight>;
    /** The repositories the board tracks (`GET /api/repos`) — read-only. */
    listRepos(): Promise<VisibleRepos>;
    /** The caller's workspace read (`GET /api/workspace`): executor profiles. */
    workspace(): Promise<WorkspaceView>;
    listSkills(): Promise<SkillView[]>;
    /** The connections the caller may select: the org's plus their own. Never a credential. */
    listConnections(): Promise<ConnectionView[]>;
    /** The board's release version (`GET /api/version`), an open route. */
    version(): Promise<{ version: string }>;
    /** Who the credential acts as (`GET /api/auth/me`); a bad token is the board's 401, never a guess. */
    me(): Promise<AuthMe>;
}

/** The slice of `GET /api/auth/me` the CLI reports — copied, since the CLI imports nothing of the board's. */
export type AuthMe =
    | { authenticated: false }
    | {
          authenticated: true;
          user: { id: string; login: string; name: string | null };
          role: string;
          organization: { id: string; name: string };
          mode: string;
      };

/** The tracked-repository read: the repositories the board runs tasks against. */
export interface VisibleRepos {
    repos: { owner: string; name: string; private: boolean; defaultBranch: string | null; pushedAt: string | null }[];
    installation: unknown;
    meta: { fetchedAt: string | null; error: string | null };
}

/** One `GET /api/repos` answer: a page and the next page's position (null on the last). */
interface RepoPage extends VisibleRepos {
    cursor: string | null;
}

export interface SkillView {
    name: string;
    description: string;
    requires: {
        tools: string[];
        connections: { name: string; env: string[]; selectedBy: string | null }[];
    };
}

export interface ConnectionView {
    id: string;
    provider: string;
    credential: string;
    /** `personal`: a connection belongs to the member who authorized it. */
    ownership: string;
    principal: string | null;
    site: string;
    account: string;
    access: string;
    status: string;
    createdAt: string;
}

type Fetch = typeof globalThis.fetch;

export const HTTP_OK = 200;
/** The board's code for an answer that lost to an earlier one (`ERROR_CODES.QUESTION_ANSWERED`). */
export const QUESTION_ANSWERED_CODE = 'QUESTION_ANSWERED';
const MS_PER_SECOND = 1000;

/**
 * One job's route prefix, with the id ENCODED. The board validates ids as uuids, but routing
 * happens first: an unencoded `a/../b` normalizes to another job's route before anyone looks at
 * it, and a `?` in an id starts a query string. Encoding keeps a mistyped id a 404 about what was
 * typed rather than an action against whatever it resolved to — and every path goes through here
 * so none can be left out.
 */
const jobPath = (id: string): string => `/api/jobs/${encodeURIComponent(id)}`;

/** The task list's query string (with its `?`), omitting every filter that was not given. */
function taskQuery(filters: Record<string, string | number | undefined>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value !== undefined) params.set(key, String(value));
    const query = params.toString();
    return query ? `?${query}` : '';
}
/** A queued-command edit's request: the command is the whole body, like a follow-up's. */
const editInit = (headers: Record<string, string>, command: string): RequestInit => ({
    method: 'PATCH',
    headers: { ...headers, [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE },
    body: JSON.stringify({ command }),
});

function isWait(value: unknown): value is JobWait {
    if (typeof value !== 'object' || value === null) return false;
    const wait = value as Partial<Record<keyof JobWait, unknown>>;
    return (
        WAIT_RESULTS.some((result) => result === wait.result) &&
        typeof wait.rootJobId === 'string' &&
        typeof wait.headJobId === 'string' &&
        typeof wait.headStatus === 'string' &&
        typeof wait.job === 'object' &&
        wait.job !== null
    );
}

type ReadRoutes =
    | 'activity'
    | 'artifactStreams'
    | 'readArtifacts'
    | 'listRepos'
    | 'workspace'
    | 'listSkills'
    | 'listConnections'
    | 'version'
    | 'me';

/** The plain GET reads, over whatever `get` does to fetch one authenticated path. */
function readRoutes(get: (path: string) => Promise<unknown>): Pick<BoardClient, ReadRoutes> {
    return {
        async listRepos() {
            // The board answers one page at a time; the CLI lists them all, so it follows the cursor to the end.
            const first = (await get('/api/repos')) as RepoPage;
            const byName = new Map(first.repos.map((repo) => [`${repo.owner}/${repo.name}`, repo]));
            let error = first.meta.error;
            const seen = new Set<string>();
            for (let cursor = first.cursor; cursor !== null; ) {
                if (seen.has(cursor)) throw new Error('the board repeated a repository page cursor');
                seen.add(cursor);
                const page = (await get(`/api/repos?cursor=${encodeURIComponent(cursor)}`)) as RepoPage;
                for (const repo of page.repos) byName.set(`${repo.owner}/${repo.name}`, repo);
                error ??= page.meta.error;
                cursor = page.cursor;
            }
            const visible: VisibleRepos = {
                repos: [...byName.values()],
                installation: first.installation,
                meta: { fetchedAt: first.meta.fetchedAt, error },
            };
            return visible;
        },
        async workspace() {
            return (await get('/api/workspace')) as WorkspaceView;
        },
        async listSkills() {
            return ((await get('/api/skills')) as { skills: SkillView[] }).skills;
        },
        async listConnections() {
            return ((await get('/api/connections')) as { connections: ConnectionView[] }).connections;
        },
        async version() {
            return (await get('/api/version')) as { version: string };
        },
        async me() {
            return (await get('/api/auth/me')) as AuthMe;
        },
        async activity(id) {
            return (await get(`${jobPath(id)}/activity`)) as JobActivity;
        },
        async artifactStreams(id, filters) {
            return (await get(`${jobPath(id)}/artifacts${taskQuery({ ...filters })}`)) as {
                jobId: string;
                streams: readonly ArtifactStream[];
            };
        },
        async readArtifacts(id, filters) {
            return (await get(`${jobPath(id)}/artifacts/read${taskQuery({ ...filters })}`)) as ArtifactPage;
        },
    };
}

export function createBoardClient({
    url,
    token,
    fetch = globalThis.fetch,
    signal,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    readRetries = DEFAULT_READ_RETRIES,
    deadlineAt,
    clock = realClock,
}: {
    url: string;
    /** The personal access token, when the board requires one. Empty against AUTH_MODE=none. */
    token?: string | undefined;
    fetch?: Fetch | undefined;
    /** Aborts every in-flight request — a local interrupt, which never touches the task. */
    signal?: AbortSignal | undefined;
    /** One attempt's deadline, headers and body read included. */
    requestTimeoutMs?: number | undefined;
    /** How many times a failed read or keyed write is re-issued; an unkeyed write never is. */
    readRetries?: number | undefined;
    /** The total wait budget's end on `clock`: no attempt or backoff runs past it (plus a grace). */
    deadlineAt?: number | undefined;
    clock?: BoardClock | undefined;
}): BoardClient {
    const authHeaders = (): Record<string, string> =>
        // Omitted rather than sent empty: a board with no auth would otherwise see a Bearer
        // header with nothing in it, which is a credential that failed rather than one that was
        // never offered.
        token ? { authorization: `Bearer ${token}` } : {};

    const { request, remainingMs } = createTransport({
        url,
        fetch,
        signal,
        requestTimeoutMs,
        readRetries,
        deadlineAt,
        clock,
    });
    const at = (path: string) => () => ({ path, holdMs: 0 });

    /** The headers of a write that may carry a key: the key, when one was named. */
    const keyHeader = (key: string | undefined): Record<string, string> =>
        key === undefined ? {} : { [IDEMPOTENCY_KEY_HEADER]: key };

    /** A create-shaped write's answer: the body, marked when the board says it was a replay. */
    const created = async (path: string, init: RequestInit): Promise<JobCreated> => {
        let replayed = false;
        const payload = (await request(at(path), init, (response) => {
            replayed = response.headers.get(IDEMPOTENCY_REPLAYED_HEADER) === 'true';
        })) as JobCreated;
        return replayed ? { ...payload, replayed } : payload;
    };

    const archiving = async (id: string, verb: 'archive' | 'unarchive') =>
        (await request(at(`${jobPath(id)}/${verb}`), { method: 'POST', headers: authHeaders() })) as JobArchived;

    return {
        async createJob({ idempotencyKey, ...fields }) {
            // An absent optional field is `undefined`, which JSON leaves out: the board is the validator,
            // and a key that is not there is not a value it has to refuse.
            return created('/api/jobs', {
                method: 'POST',
                headers: { ...authHeaders(), ...keyHeader(idempotencyKey), [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE },
                body: JSON.stringify(fields),
            });
        },

        async listJobs(filters) {
            const params = new URLSearchParams();
            if (filters.status !== undefined) params.set('status', filters.status);
            if (filters.limit !== undefined) params.set('limit', String(filters.limit));
            if (filters.repo !== undefined) params.set('repo', filters.repo);
            const query = params.toString();
            const payload = (await request(at(`/api/jobs${query ? `?${query}` : ''}`), {
                headers: authHeaders(),
            })) as { jobs: BoardJobRecord[] };
            return payload.jobs;
        },

        async listTasks(filters) {
            const query = taskQuery(filters);
            return ((await request(at(`/api/tasks${query}`), { headers: authHeaders() })) as { page: BoardTaskPage })
                .page;
        },

        async getJob(id) {
            return (await request(at(jobPath(id)), { headers: authHeaders() })) as BoardJobRecord;
        },

        async waitForJob(id, timeoutSeconds) {
            // The wait is a parameter of the job read, not a route of its own — and only of the
            // job read: the thread read takes no wait parameters at all.
            // The hold is re-derived per attempt: a retry asks for what is left of the budget, not
            // for the hold the first attempt started with.
            const target = (retry: boolean) => {
                const holdSeconds = retry
                    ? Math.max(1, Math.min(timeoutSeconds, Math.ceil(remainingMs() / MS_PER_SECOND)))
                    : timeoutSeconds;
                const query = new URLSearchParams({ waitFor: 'terminal', timeout: String(holdSeconds) });
                return { path: `${jobPath(id)}?${query}`, holdMs: holdSeconds * MS_PER_SECOND };
            };
            const payload = await request(target, { headers: authHeaders() });
            if (!isWait(payload)) {
                throw new BoardError(`${jobPath(id)} answered a wait with no result`, HTTP_OK, MALFORMED_RESPONSE_CODE);
            }
            return payload;
        },

        async thread(id) {
            const payload = (await request(at(`${jobPath(id)}/thread`), { headers: authHeaders() })) as {
                jobs: BoardJobRecord[];
            };
            return payload.jobs;
        },

        ...readRoutes((path) => request(at(path), { headers: authHeaders() })),

        ...batchRoutes((path, init, onResponse) => request(at(path), init, onResponse), authHeaders),
        ...operatorRoutes((path, init) => request(at(path), init), authHeaders),
        ...agentRoutes((path, init) => request(at(path), init), authHeaders),

        ...attachRoutes(request, authHeaders),

        ...preflightRoutes(request, authHeaders),

        async followUp(id, command, idempotencyKey, { attachments, model } = {}) {
            // Command, uploads and a chosen model only: repo, executor, agent and session come from the parent.
            return created(`${jobPath(id)}/follow-up`, {
                method: 'POST',
                headers: { ...authHeaders(), ...keyHeader(idempotencyKey), [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE },
                body: JSON.stringify({ command, model, ...(attachments?.length ? { attachments } : {}) }),
            });
        },

        async retry(id, idempotencyKey) {
            return created(`${jobPath(id)}/retry`, {
                method: 'POST',
                headers: { ...authHeaders(), ...keyHeader(idempotencyKey) },
            });
        },

        async editJob(id, command) {
            return (await request(at(jobPath(id)), editInit(authHeaders(), command))) as JobEdited;
        },

        async reopenJob(id) {
            return (await request(at(`${jobPath(id)}/reopen`), {
                method: 'POST',
                headers: authHeaders(),
            })) as JobReopened;
        },

        // The three actions take no body, so they send no content-type either — a forced done aside.
        async stopJob(id) {
            return (await request(at(`${jobPath(id)}/stop`), { method: 'POST', headers: authHeaders() })) as JobStopped;
        },

        async markDone(id, force = false) {
            const init = force
                ? {
                      method: 'POST',
                      headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE },
                      body: JSON.stringify({ force: true }),
                  }
                : { method: 'POST', headers: authHeaders() };
            return (await request(at(`${jobPath(id)}/done`), init)) as JobDone | BatchThreadClosed;
        },

        archiveJob: (id) => archiving(id, 'archive'),
        unarchiveJob: (id) => archiving(id, 'unarchive'),

        async answerQuestion(id, questionId, answers) {
            return (await request(at(`${jobPath(id)}/questions/${encodeURIComponent(questionId)}/answer`), {
                method: 'POST',
                headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE },
                body: JSON.stringify({ answers }),
            })) as QuestionRecord;
        },
    };
}
