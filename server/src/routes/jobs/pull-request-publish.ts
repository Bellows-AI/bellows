import { ERROR_CODES, MAX_PR_BODY_CHARS, MAX_PR_TITLE_CHARS, type PrPublishAction } from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../../auth/plugin.js';
import { cancelledSignalOf } from '../../bridge-binding.js';
import { guard } from '../../error-handler.js';
import { GitHubPullRequestError, publishPullRequest, type PrErrorKind } from '../../github/pull-request-write.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad, body } from '../helpers.js';

/**
 * `POST /api/pull-requests`: a running repository task opens its own branch's pull request, or rewrites the open one's
 * title and body (docs/gateway-github.md). The target is never read off the body: the repository and base branch are
 * the thread root's, the head is `factory/<thread root id>` like the driver's (`driver/src/publish/publish.ts`).
 */

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_FAILED_DEPENDENCY = 424;
const HTTP_UNAVAILABLE = 503;
const MS_PER_SECOND = 1000;
const TASK_BRANCH_PREFIX = 'factory/';
const ACCEPTED_FIELDS: ReadonlySet<string> = new Set(['title', 'body', 'draft']);
const FORBIDDEN_MESSAGE = 'Only a running task with a repository opens its pull request.';

interface Refusal {
    status: number;
    code: string;
    message: string;
}

/** What each kind of GitHub failure tells the agent; GitHub's own text and every credential stay out of it. */
const FAILURES: Record<PrErrorKind, Refusal> = {
    branch_not_pushed: {
        status: HTTP_CONFLICT,
        code: ERROR_CODES.PR_BRANCH_NOT_PUSHED,
        message: 'The task branch is not on GitHub yet. Run git push for the task branch, then call this again.',
    },
    nothing_to_compare: {
        status: HTTP_CONFLICT,
        code: ERROR_CODES.PR_NOTHING_TO_COMPARE,
        message:
            'The task branch has no commits beyond its base branch. Commit and push your work, then call this again.',
    },
    permission: {
        status: HTTP_FORBIDDEN,
        code: ERROR_CODES.PR_PERMISSION_MISSING,
        message:
            'The GitHub App is not allowed to write pull requests in this repository. An administrator must grant it Pull requests: write.',
    },
    not_found: {
        status: HTTP_FORBIDDEN,
        code: ERROR_CODES.PR_PERMISSION_MISSING,
        message: 'GitHub cannot see this repository through the GitHub App: it is not installed on it.',
    },
    rate_limited: {
        status: HTTP_TOO_MANY_REQUESTS,
        code: ERROR_CODES.PR_RATE_LIMITED,
        message: 'GitHub is rate limiting the GitHub App. Wait and call this again; nothing was changed.',
    },
    credential: {
        status: HTTP_FAILED_DEPENDENCY,
        code: ERROR_CODES.PR_GITHUB_UNAVAILABLE,
        message: 'The board could not get a GitHub credential. Try again shortly; nothing was changed.',
    },
    unavailable: {
        status: HTTP_FAILED_DEPENDENCY,
        code: ERROR_CODES.PR_GITHUB_UNAVAILABLE,
        message: 'GitHub is unavailable. Try again shortly; nothing was confirmed.',
    },
    lost: {
        status: HTTP_FAILED_DEPENDENCY,
        code: ERROR_CODES.PR_GITHUB_UNAVAILABLE,
        message: 'GitHub did not give a usable answer. Try again; a repeat never opens a second pull request.',
    },
    // GitHub said one exists and the lookup did not find it: unconfirmed, so nothing more is created.
    already_exists: {
        status: HTTP_FAILED_DEPENDENCY,
        code: ERROR_CODES.PR_GITHUB_UNAVAILABLE,
        message: 'GitHub says a pull request exists for this branch but it could not be read. Try again shortly.',
    },
    refused: {
        status: HTTP_UNPROCESSABLE,
        code: ERROR_CODES.BAD_PULL_REQUEST,
        message: 'GitHub refused the pull request. Check the title and body, and that the branch is pushed.',
    },
};

/** The validated `{ title, body, draft }`, or the sentence saying what is wrong. Nothing here reaches GitHub. */
function parseInput(fields: Record<string, unknown>): { title: string; body: string; draft: boolean } | string {
    const unknown = Object.keys(fields).filter((key) => !ACCEPTED_FIELDS.has(key));
    if (unknown.length > 0) {
        return `Unknown field ${unknown.map((key) => JSON.stringify(key)).join(', ')}: the target comes from the task, send only title, body and draft.`;
    }
    const { title, body: text, draft = false } = fields;
    if (typeof title !== 'string' || title.trim() === '' || title.length > MAX_PR_TITLE_CHARS) {
        return `title is text of 1 to ${MAX_PR_TITLE_CHARS} characters`;
    }
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_PR_BODY_CHARS) {
        return `body is text of 1 to ${MAX_PR_BODY_CHARS} characters`;
    }
    if (typeof draft !== 'boolean') return 'draft is true or false';
    return { title, body: text, draft };
}

const actionStatus = (action: PrPublishAction): number => (action === 'created' ? HTTP_CREATED : HTTP_OK);

async function handlePublish(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    // Before the first await: a call cancelled while the board reads or GitHub answers must not write afterwards. A network
    // client leaving closes the reply; a bridged call (how a task calls) carries its own cancellation.
    const abort = new AbortController();
    const cancelled = cancelledSignalOf(request.raw);
    cancelled?.addEventListener('abort', () => abort.abort(), { once: true });
    if (cancelled?.aborted) abort.abort();
    reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) abort.abort();
    });
    const task = callerOf(request)?.task;
    if (!task || task.kind !== 'task') return bad(reply, ERROR_CODES.FORBIDDEN, FORBIDDEN_MESSAGE, HTTP_FORBIDDEN);
    const input = parseInput(body(request.body));
    if (typeof input === 'string') return bad(reply, ERROR_CODES.BAD_PULL_REQUEST, input, HTTP_BAD_REQUEST);
    const rt = await orgs.for(orgOf(request));
    if (!rt?.jobs)
        return bad(reply, ERROR_CODES.JOBS_UNAVAILABLE, 'No job board for this organization', HTTP_UNAVAILABLE);
    if (!rt.pullRequestWrites) {
        return bad(
            reply,
            ERROR_CODES.UNAVAILABLE,
            'This board has no GitHub App installation to open pull requests with.',
            HTTP_UNAVAILABLE
        );
    }
    const { jobs, pullRequestWrites: github } = rt;
    // The attempt's own record: a failed read is a 503, and a run that is not found is not "a task without a repository".
    const own = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'pull request target read failed'),
        () => jobs.subtaskDefaultsOf(task.jobId)
    );
    if (!own.ok) return reply;
    if (own.value === null || own.value.repo === null) {
        return bad(reply, ERROR_CODES.FORBIDDEN, FORBIDDEN_MESSAGE, HTTP_FORBIDDEN);
    }
    const target = {
        repo: own.value.repo,
        branch: `${TASK_BRANCH_PREFIX}${task.rootJobId}`,
        base: own.value.baseBranch,
    };
    try {
        const published = await publishPullRequest(github, target, input, abort.signal);
        return reply.code(actionStatus(published.action)).send(published);
    } catch (e) {
        if (!(e instanceof GitHubPullRequestError)) throw e;
        // The kind and the status only: GitHub's text can carry the branch or repository, never a credential, but is not ours to relay.
        request.log.warn({ kind: e.kind, repo: target.repo }, 'pull request publish failed');
        const failure = FAILURES[e.kind];
        if (e.kind === 'rate_limited' && e.retryAfterMs !== null) {
            void reply.header('retry-after', String(Math.ceil(e.retryAfterMs / MS_PER_SECOND)));
        }
        return bad(reply, failure.code, failure.message, failure.status);
    }
}

export function pullRequestPublishRoutes({ orgs }: { orgs: OrgRegistry }): FastifyPluginAsync {
    return async (app) => {
        app.post('/api/pull-requests', (request, reply) => handlePublish(orgs, request, reply));
    };
}
