import { createHash } from 'node:crypto';
import { isBranchName, READ_NOT_FOUND } from '@factory-ai/core/batch';
import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { orgOf } from '../auth/plugin.js';
import type { AppConfig } from '../config.js';
import { BranchCursorError, type InstallationRepo } from '../github/app-client.js';
import { GitHubReadError } from '../github/pr-read.js';
import type { OrgRegistry } from '../orgs.js';
import { bad, checkReposVisible } from './helpers.js';

const HTTP_OK = 200;
const HTTP_UNAVAILABLE = 503;
const BRANCH_QUERY_LIMIT = 255;
const CURSOR_LIMIT = 512;

/** Rows per `/api/repos` page. */
export const REPO_PAGE_SIZE = 100;
const REPO_QUERY_LIMIT = 200;

/** `q` is a short digest of the trimmed query, so the cursor stays small however long the query is. */
interface RepoCursor {
    q: string;
    o: number;
}

const DIGEST_HEX_LENGTH = 16;
const queryDigest = (query: string): string =>
    createHash('sha256').update(query).digest('hex').slice(0, DIGEST_HEX_LENGTH);

const encodeRepoCursor = (query: string, offset: number): string =>
    Buffer.from(JSON.stringify({ q: queryDigest(query), o: offset } satisfies RepoCursor)).toString('base64url');

/** The offset a cursor this board issued for `query` carries; null for anything else. */
function decodeRepoCursor(raw: string, query: string): number | null {
    if (raw.length > CURSOR_LIMIT) return null;
    try {
        const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<RepoCursor> | null;
        const offset = parsed?.o;
        if (parsed?.q !== queryDigest(query) || typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0)
            return null;
        return offset;
    } catch {
        return null;
    }
}

/** The trimmed query and page offset a request asks for, or the 400 it earns. */
function repoRequest(
    q: string | undefined,
    cursor: string | undefined
): { query: string; offset: number } | { code: string; message: string } {
    const query = (q ?? '').trim();
    if (query.length > REPO_QUERY_LIMIT) {
        return { code: ERROR_CODES.BAD_REPO_QUERY, message: `q must be at most ${REPO_QUERY_LIMIT} characters` };
    }
    const offset = cursor === undefined ? 0 : decodeRepoCursor(cursor, query);
    if (offset === null) {
        return { code: ERROR_CODES.BAD_REPO_CURSOR, message: 'cursor is not one this board issued for this query' };
    }
    return { query, offset };
}

/** The rows of `list` whose owner/name contains `query` (all for a blank one), most recently pushed first. */
function matchRepos(list: readonly InstallationRepo[], query: string): InstallationRepo[] {
    const needle = query.toLowerCase();
    const found = needle === '' ? [...list] : list.filter((r) => `${r.owner}/${r.name}`.toLowerCase().includes(needle));
    return found.sort(byRecency);
}

/** Most recently pushed first, never-pushed last, then by name: where somebody's own repositories are. */
function byRecency(a: InstallationRepo, b: InstallationRepo): number {
    if (a.pushedAt !== b.pushedAt) {
        if (a.pushedAt === null) return 1;
        if (b.pushedAt === null) return -1;
        return b.pushedAt.localeCompare(a.pushedAt);
    }
    return `${a.owner}/${a.name}`.localeCompare(`${b.owner}/${b.name}`);
}

export interface RepoRouteDeps {
    /** The per-org runtimes; the repo list a request touches is the caller's org's. */
    orgs: OrgRegistry;
    config: AppConfig;
}

const branchesUnavailable = (reply: FastifyReply, message: string) =>
    bad(reply, ERROR_CODES.BRANCHES_UNAVAILABLE, message, HTTP_UNAVAILABLE);

/** A prefix of a branch name (the full rule's alphabet, a partial trailing segment allowed) and an opaque cursor. */
function branchRequestRefusal(query: string | undefined, cursor: string | undefined) {
    if (query !== undefined && (query.length > BRANCH_QUERY_LIMIT || !isBranchName(query))) {
        return { code: ERROR_CODES.BAD_BRANCH_QUERY, message: 'q must be the start of a git branch name' };
    }
    if (cursor !== undefined && cursor.length > CURSOR_LIMIT) {
        return { code: ERROR_CODES.BAD_BRANCH_CURSOR, message: 'cursor is not one this board issued' };
    }
    return null;
}

/** A failed branch read: a bad cursor and a repo GitHub does not know are the caller's; the rest is unconfirmed. */
function branchReadRefusal(
    request: FastifyRequest,
    reply: FastifyReply,
    repo: { owner: string; name: string },
    e: unknown
) {
    if (e instanceof BranchCursorError) {
        return bad(reply, ERROR_CODES.BAD_BRANCH_CURSOR, 'cursor is not one this board issued for this query');
    }
    if (e instanceof GitHubReadError && e.kind === READ_NOT_FOUND) {
        return bad(
            reply,
            ERROR_CODES.UNKNOWN_REPO,
            `"${repo.owner}/${repo.name}" is not a repository this board tracks`
        );
    }
    request.log.error({ err: e }, 'branch list read failed');
    return branchesUnavailable(reply, 'Branches could not be read. Try again shortly.');
}

/** Branch names for the composer's base-branch picker. */
function registerBranchRoute(app: FastifyInstance, orgs: OrgRegistry) {
    // Branch names for the composer's base-branch picker. One GitHub request per call; the cursor
    // carries the next position. A read that did not confirm is a 503, never an empty list.
    app.get<{ Params: { owner: string; name: string }; Querystring: { q?: string; cursor?: string } }>(
        '/api/repos/:owner/:name/branches',
        async (request, reply) => {
            const { owner, name } = request.params;
            const { q, cursor } = request.query;
            const query = q === '' ? undefined : q;
            const refused = branchRequestRefusal(query, cursor);
            if (refused) return bad(reply, refused.code, refused.message);
            const rt = await orgs.for(orgOf(request));
            if (!rt?.listBranches) return branchesUnavailable(reply, 'Branches cannot be read on this board');
            const visible = await checkReposVisible(rt.repos, [{ owner, name }], { subject: 'the repository' });
            if (!visible.ok) return bad(reply, visible.code, visible.message, visible.status);
            try {
                const page = await rt.listBranches(`${owner}/${name}`, {
                    ...(query === undefined ? {} : { query }),
                    ...(cursor === undefined ? {} : { cursor }),
                });
                const defaultBranch =
                    (await rt.repos.detail()).repos.find((r) => r.owner === owner && r.name === name)?.defaultBranch ??
                    null;
                return reply.code(HTTP_OK).send({ branches: page.names, cursor: page.cursor, defaultBranch });
            } catch (e) {
                return branchReadRefusal(request, reply, { owner, name }, e);
            }
        }
    );
}

/**
 * What the caller's organization's App installation can see, for the repository picker.
 *
 * A route rather than a field on `/api/stats`'s `meta`, even though both describe repositories, and
 * the distinction is worth keeping straight: `meta.repos` is what the figures on the page were
 * *measured over*, while this is what a member could *choose to check out*. They come from the same
 * installation and could still diverge tomorrow, and conflating them would make the picker's
 * contents depend on a stats fetch having succeeded.
 *
 * One page of REPO_PAGE_SIZE, searched and ordered over the cached list; total counts the whole tracked list.
 */
export const repoRoutes =
    ({ config: _config, orgs }: RepoRouteDeps): FastifyPluginAsync =>
    async (app) => {
        app.get<{ Querystring: { q?: string; cursor?: string } }>('/api/repos', async (request, reply) => {
            const asked = repoRequest(request.query.q, request.query.cursor);
            if ('code' in asked) return bad(reply, asked.code, asked.message);
            const { query, offset } = asked;
            const orgId = orgOf(request);
            const rt = await orgs.for(orgId);
            // Principal-carried org ids are FK-guaranteed, so null is a failed build, not a typo.
            if (!rt)
                return bad(reply, ERROR_CODES.REPOS_UNAVAILABLE, `No runtime for '${orgId}'; retry`, HTTP_UNAVAILABLE);
            const repos = rt.repos;

            const { repos: list, installation, error } = await repos.detail();
            const matched = matchRepos(list, query);
            const end = offset + REPO_PAGE_SIZE;
            const page = matched.slice(offset, end);

            // 200 with a named error and the last good list, never 503. Same rule /api/stats
            // follows: a failed refresh must keep the last good answer on screen and explain
            // itself, because an empty picker and an unreachable GitHub look identical otherwise.
            return reply.code(HTTP_OK).send({
                repos: page.map((repo) => ({
                    owner: repo.owner,
                    name: repo.name,
                    private: repo.private,
                    defaultBranch: repo.defaultBranch,
                    pushedAt: repo.pushedAt,
                })),
                cursor: end < matched.length ? encodeRepoCursor(query, end) : null,
                total: list.length,
                matched: matched.length,
                installation,
                meta: {
                    fetchedAt: repos.fetchedAt() === null ? null : new Date(repos.fetchedAt()!).toISOString(),
                    // An empty list with no error is a real state, and the SPA renders a different
                    // thing for it: the App is installed nowhere, or on no repositories yet.
                    error,
                },
            });
        });
        registerBranchRoute(app, orgs);
    };
