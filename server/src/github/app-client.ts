import {
    MERGE_ERR_NOT_SENT,
    MERGE_ERR_UNCERTAIN,
    READ_BINDING,
    READ_TRANSPORT,
    type PrFacts,
} from '@factory-ai/core/batch';
import { CONTENT_TYPE_HEADER, JSON_CONTENT_TYPE, PagedWalkError, walkPages } from '@factory-ai/core/contract';
import type { FetchingGitHubConfig, Repo } from '../config.js';
import type { InstallationTokenProvider } from './app-token.js';
import { BranchCursorError, createBranchLister, type BranchPage, type PagedCall } from './branch-list.js';
import { readRepoFileAtBranchTip, type RepoFileRead } from './file-read.js';
import { classifyMergeFailure, GitHubMergeError, readMergeResponse, type MergeResult } from './pr-merge.js';
import {
    classifyReadFailure,
    GitHubReadError,
    readBranchHead,
    readPrMergeBase,
    readBranchState,
    readPullRequest,
    type BranchState,
} from './pr-read.js';
import { readRepoSkills, type RepoSkillRead } from './skill-read.js';

/**
 * What the App installation reports it can see. This replaced ORG_REPOS: the credential and the
 * repo list now come from the same place, so they cannot drift — a repo the operator listed but
 * never granted used to fail every sync with a 404 that read as a deleted repository.
 */
export interface InstallationRepo extends Repo {
    readonly private: boolean;
    readonly defaultBranch: string | null;
    /** ISO. Sorts the picker, so the repos somebody actually works in are at the top. */
    readonly pushedAt: string | null;
}

export interface Installation {
    readonly id: string;
    /** The org or user the App is installed on. Display only. */
    readonly account: string | null;
    /** `all` or `selected` — whether adding a repo needs a change on GitHub's side. */
    readonly repositorySelection: 'all' | 'selected' | null;
}

export interface InstallationListing {
    readonly repos: readonly InstallationRepo[];
    readonly installation: Installation;
}

export { BranchCursorError, type BranchPage } from './branch-list.js';

export interface GitHubAppClient {
    /**
     * The repositories and the installation that owns them, in one call.
     *
     * Together rather than as two methods because they arrive in one response.
     * `GET /installation/repositories` carries `repository_selection` alongside the page, and there
     * is no second endpoint to ask: `GET /app/installations/:id` authenticates with the App JWT,
     * not with the installation token this client holds, so reaching for it here would 403.
     */
    listRepositories(): Promise<InstallationListing>;
    /**
     * One PR's state, head, target, required contexts and checks (docs/batches.md). Rejects with a
     * `GitHubReadError` whose `kind` says why nothing was read; never resolves for a PR the
     * installation cannot see or that belongs to another repository.
     */
    readPullRequest(repo: string, number: number): Promise<PrFacts>;
    /**
     * Asks GitHub to merge a PR, bound to the head the caller decided on: GitHub refuses when the head
     * moved, and enforces protection, required checks, reviews and merge queues itself. Rejects with a
     * `GitHubMergeError` whose `kind` says whether the merge may have happened (`uncertain`).
     */
    mergePullRequest(repo: string, number: number, request: { sha: string; method: string }): Promise<MergeResult>;
    /** A branch's tip, whether it holds each commit, and the tip's checks (the stage's combined verification). */
    readBranchState(repo: string, branch: string, shas: readonly string[]): Promise<BranchState>;
    /**
     * One page of a repository's branch names: the listing, or a prefix search when `query` is set. The
     * cursor is opaque and bound to the mode and query that issued it (`BranchCursorError` otherwise); a
     * failed or malformed read rejects with a `GitHubReadError`, never a shorter list.
     */
    listBranches(repo: string, request: { query?: string; cursor?: string }): Promise<BranchPage>;
    /** A branch's tip commit, or null when it cannot be read. */
    readBranchHead(repo: string, branch: string): Promise<string | null>;
    /** A pull request's merge-base, null when GitHub confirms it is absent; rejects with a `GitHubReadError` when unconfirmed. */
    readPrMergeBase(repo: string, number: number): Promise<string | null>;
    /**
     * A repository file at the tip of `branch` (the default branch when null), pinned to the commit
     * it was read at. Null when the installation cannot see the repository or branch; rejects with a
     * `GitHubReadError` for a failure that says nothing about the repository (rate limit, transport).
     */
    readFileAtBranchTip(repo: string, branch: string | null, path: string): Promise<RepoFileRead | null>;
    /**
     * The repository's own `.claude/skills` at the tip of `branch` (the default branch when null).
     * Resolves only for a confirmed answer (a 404 skills directory is `skills: []`); every other
     * failure, including `signal` aborting or the deadline, rejects.
     */
    listRepoSkills(
        repo: string,
        branch: string | null,
        dirs: readonly string[],
        signal?: AbortSignal
    ): Promise<RepoSkillRead>;
}

/** GitHub's page size for the repositories listing — the standard, and the largest, `per_page`. */
const PAGE_SIZE = 100;

const REQUEST_TIMEOUT_MS = 20_000;

/** Rulesets change rarely; reading them on every 60 s poll would spend the installation's rate limit. */
const RULES_TTL_MS = 300_000;

/** How much of a failed response's body is worth quoting back in the thrown error. */
const ERROR_DETAIL_LIMIT = 200;

interface RepoPage {
    total_count?: number;
    repository_selection?: string;
    repositories?: RepoPayload[];
}

type ConfirmedRepoPage = RepoPage & { repositories: RepoPayload[] };

/**
 * One installation page, confirmed: `repositories` must be an array, and a page that lists repositories
 * must say how many there are. Anything else is a malformed read (so RepoSource keeps the last confirmed
 * listing), never an end of the list.
 */
function confirmRepoPage(raw: unknown): ConfirmedRepoPage {
    const body = raw as RepoPage | null;
    if (!Array.isArray(body?.repositories)) {
        throw new GitHubReadError('installation repositories answer has no repositories list', READ_BINDING);
    }
    if (body.repositories.length > 0 && typeof body.total_count !== 'number') {
        throw new GitHubReadError('installation repositories answer has no total_count', READ_BINDING);
    }
    return body as ConfirmedRepoPage;
}

interface RepoPayload {
    name?: string;
    private?: boolean;
    default_branch?: string | null;
    pushed_at?: string | null;
    owner?: { login?: string };
}

/** One authenticated GET: the parsed body and the `Link` header; a non-2xx is a classified `GitHubReadError`. */
function pagedCaller(
    github: FetchingGitHubConfig,
    tokens: InstallationTokenProvider,
    fetchFn: typeof fetch,
    now: () => number
): PagedCall {
    return async (path, signal) => {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const response = await fetchFn(`${github.apiUrl}${path}`, {
            headers: {
                authorization: `Bearer ${await tokens.get()}`,
                accept: 'application/vnd.github+json',
                // GitHub rejects an API request with no User-Agent outright.
                'user-agent': 'factory-ai',
            },
            // Well under the observation lease: a stalled request must fail as transport, not hold a pass.
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, ERROR_DETAIL_LIMIT);
            throw classifyReadFailure(path, { status: response.status, headers: response.headers, detail }, now());
        }
        return { body: await response.json(), link: response.headers.get('link') };
    };
}

// A dropped connection or a token mint that failed is the provider being unreachable.
const readError = (e: unknown): GitHubReadError =>
    e instanceof GitHubReadError ? e : new GitHubReadError((e as Error).message, READ_TRANSPORT);
/**
 * Both conditions, not just the count: an empty page ends the walk even if total_count
 * disagrees, which is what stops a miscount from walking forever.
 */
const isLastPage = (body: RepoPage, batchLength: number, repoCount: number): boolean =>
    batchLength === 0 || (typeof body.total_count === 'number' && repoCount >= body.total_count);

/** Every installation page through the shared walk: a malformed page is a `GitHubReadError`, never a shorter list. */
async function walkInstallationRepos(
    call: (path: string) => Promise<unknown>,
    toInstallationRepo: (repo: RepoPayload) => InstallationRepo | null
): Promise<{ repos: InstallationRepo[]; selection: string | undefined }> {
    const repos: InstallationRepo[] = [];
    let selection: string | undefined;
    let pageNumber = 0;
    await walkPages<RepoPayload, number>(
        async (at) => confirmRepoPage(await call(`/installation/repositories?per_page=${PAGE_SIZE}&page=${at ?? 1}`)),
        (raw) => {
            const body = raw as ConfirmedRepoPage;
            selection ??= body.repository_selection;
            for (const repo of body.repositories) {
                const parsed = toInstallationRepo(repo);
                if (parsed) repos.push(parsed);
            }
            pageNumber += 1;
            return {
                items: body.repositories,
                next: isLastPage(body, body.repositories.length, repos.length) ? null : pageNumber + 1,
                ...(typeof body.total_count === 'number' ? { total: body.total_count } : {}),
            };
        },
        String
    ).catch((e: unknown) => {
        if (!(e instanceof PagedWalkError)) throw e;
        throw new GitHubReadError(`installation repositories walk refused: ${e.message}`, READ_BINDING);
    });
    return { repos, selection };
}

interface UserRepoPayload extends RepoPayload {
    permissions?: { push?: boolean };
}

/**
 * Every page of `GET /user/repos` — a PAT has no installation to report its repositories — keeping the ones the
 * token can push to. Each page is a bare list; a short page is the last, and anything but a list is a malformed
 * read, never a shorter list.
 */
async function walkUserRepos(
    call: (path: string) => Promise<unknown>,
    toInstallationRepo: (repo: RepoPayload) => InstallationRepo | null
): Promise<InstallationRepo[]> {
    const repos: InstallationRepo[] = [];
    let pageNumber = 0;
    await walkPages<UserRepoPayload, number>(
        async (at) => {
            const body = await call(`/user/repos?per_page=${PAGE_SIZE}&page=${at ?? 1}`);
            if (!Array.isArray(body)) {
                throw new GitHubReadError('user repositories answer is not a list', READ_BINDING);
            }
            return body;
        },
        (raw) => {
            const page = raw as UserRepoPayload[];
            for (const repo of page) {
                if (repo.permissions?.push !== true) continue;
                const parsed = toInstallationRepo(repo);
                if (parsed) repos.push(parsed);
            }
            pageNumber += 1;
            return { items: page, next: page.length < PAGE_SIZE ? null : pageNumber + 1 };
        },
        String
    ).catch((e: unknown) => {
        if (!(e instanceof PagedWalkError)) throw e;
        throw new GitHubReadError(`user repositories walk refused: ${e.message}`, READ_BINDING);
    });
    return repos;
}

export function createGitHubAppClient(
    github: FetchingGitHubConfig,
    tokens: InstallationTokenProvider,
    fetchFn: typeof fetch = fetch,
    now: () => number = Date.now
): GitHubAppClient {
    const callPage = pagedCaller(github, tokens, fetchFn, now);
    const call = async (path: string, signal?: AbortSignal): Promise<unknown> => (await callPage(path, signal)).body;

    // Only successful ruleset answers are kept; a failure is asked again next time.
    const rules = new Map<string, { at: number; body: unknown }>();
    const cachedCall = async (path: string): Promise<unknown> => {
        if (!path.includes('/rules/branches/')) return call(path);
        const hit = rules.get(path);
        if (hit && now() - hit.at < RULES_TTL_MS) return hit.body;
        const body = await call(path);
        rules.set(path, { at: now(), body });
        return body;
    };

    /**
     * Skipped rather than thrown: one malformed entry must not cost the whole list, and there is
     * nothing an operator could do about it from here anyway.
     */
    const toInstallationRepo = (repo: RepoPayload): InstallationRepo | null => {
        if (!repo.name || !repo.owner?.login) return null;
        return Object.freeze({
            owner: repo.owner.login,
            name: repo.name,
            private: repo.private ?? false,
            defaultBranch: repo.default_branch ?? null,
            pushedAt: repo.pushed_at ?? null,
        });
    };

    const fetchInstallationRepos = () => walkInstallationRepos(call, toInstallationRepo);

    const listBranchPage = createBranchLister(callPage, github.apiUrl);

    const merge = async (repo: string, number: number, request: { sha: string; method: string }) => {
        const path = `/repos/${repo}/pulls/${number}/merge`;
        // No token, no request: nothing can have been merged, unlike a request that was sent.
        const token = await tokens.get().catch((e: Error) => {
            throw new GitHubMergeError(e.message, MERGE_ERR_NOT_SENT);
        });
        let response: Response;
        try {
            response = await fetchFn(`${github.apiUrl}${path}`, {
                method: 'PUT',
                headers: {
                    authorization: `Bearer ${token}`,
                    accept: 'application/vnd.github+json',
                    [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE,
                    'user-agent': 'factory-ai',
                },
                body: JSON.stringify({ sha: request.sha, merge_method: request.method }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch (e) {
            // The request may have reached GitHub: the caller reconciles against the PR, never repeats blindly.
            throw new GitHubMergeError((e as Error).message, MERGE_ERR_UNCERTAIN);
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, ERROR_DETAIL_LIMIT);
            throw classifyMergeFailure(path, { status: response.status, headers: response.headers, detail }, now());
        }
        return readMergeResponse((await response.json().catch(() => null)) as Parameters<typeof readMergeResponse>[0]);
    };

    return {
        mergePullRequest: merge,

        async readBranchState(repo, branch, shas) {
            try {
                return await readBranchState(call, repo, branch, shas);
            } catch (e) {
                throw readError(e);
            }
        },

        async listBranches(repo, request) {
            try {
                return await listBranchPage(repo, request);
            } catch (e) {
                if (e instanceof BranchCursorError) throw e;
                throw readError(e);
            }
        },

        async readBranchHead(repo, branch) {
            try {
                return await readBranchHead(call, repo, branch);
            } catch (e) {
                throw readError(e);
            }
        },

        readPrMergeBase: (repo, number) =>
            readPrMergeBase(call, repo, number).catch((e: unknown) => {
                throw readError(e);
            }),

        async readFileAtBranchTip(repo, branch, path) {
            try {
                return await readRepoFileAtBranchTip(call, repo, branch, path);
            } catch (e) {
                throw readError(e);
            }
        },

        async listRepoSkills(repo, branch, dirs, signal) {
            try {
                return await readRepoSkills(call, repo, branch, signal ? { dirs, signal } : { dirs });
            } catch (e) {
                throw readError(e);
            }
        },

        async readPullRequest(repo, number) {
            try {
                return await readPullRequest(cachedCall, repo, number);
            } catch (e) {
                throw readError(e);
            }
        },

        async listRepositories() {
            // A PAT has no installation: it lists what its owner can push to, and reports no selection.
            const { repos, selection } =
                github.mode === 'pat'
                    ? { repos: await walkUserRepos(call, toInstallationRepo), selection: undefined }
                    : await fetchInstallationRepos();

            // The account is inferred from the repositories rather than looked up, for the reason on
            // the interface: the endpoint that would report it authenticates differently. Null when
            // the installation spans several owners, which it can, because "the account this is
            // installed on" is then not a single answer and a first-repo guess would be a wrong one.
            const owners = new Set(repos.map((repo) => repo.owner));
            return Object.freeze({
                repos: Object.freeze(repos),
                installation: Object.freeze({
                    id: await tokens.installationId(),
                    account: owners.size === 1 ? ([...owners][0] as string) : null,
                    repositorySelection: selection === 'all' || selection === 'selected' ? selection : null,
                }),
            });
        },
    };
}
