import { ERROR_CODES } from '@factory-ai/core/contract';
import { type GatewayRefusal, type GatewayRequest, type GatewayRoute, upstreamUrl } from '../gateway-route.js';

const DEFAULT_API_URL = 'https://api.github.com';
const REST_PREFIX = '/api/v3';
const GRAPHQL_PATH = '/api/graphql';
const META_PATH = '/meta';
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const NO_REPO = 'This task names no repository, so it has no GitHub access. Do not retry.';
const REPO_NOT_ALLOWED = 'This task may use GitHub for its own repository only. Do not retry.';
const PATH_NOT_ALLOWED = 'This GitHub API path is not served to a task. Do not retry.';
const NO_APP = 'This gateway holds no GitHub installation for the task, so it serves no GitHub API.';

const REPLAY_READ_ONLY = 'A replay may read GitHub but not write to it. Do not retry.';
const REVIEW_READ_ONLY = 'A review may read GitHub but not write to it. Do not retry.';
const READ_METHODS = new Set(['GET', 'HEAD']);

const refuse = (status: number, code: string, message: string): GatewayRefusal => ({
    refused: true,
    status,
    code,
    message,
});

const decoded = (segment: string): string | null => {
    try {
        return decodeURIComponent(segment);
    } catch {
        return null;
    }
};

/** The API path a request may take, or the refusal. `repo` is the attempt's `owner/name`. */
function apiPathOf({ method, path }: GatewayRequest, repo: string): string | GatewayRefusal {
    const notAllowed = refuse(HTTP_FORBIDDEN, 'PATH_NOT_ALLOWED', PATH_NOT_ALLOWED);
    if (path === GRAPHQL_PATH) return method === 'POST' ? '/graphql' : notAllowed;
    if (!path.startsWith(`${REST_PREFIX}/`)) return notAllowed;
    const rest = path.slice(REST_PREFIX.length);
    if (rest === META_PATH) return method === 'GET' ? META_PATH : notAllowed;
    const match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(rest);
    if (!match) return notAllowed;
    const owner = decoded(match[1] ?? '');
    const name = decoded(match[2] ?? '');
    if (owner === null || name === null || `${owner}/${name}`.toLowerCase() !== repo.toLowerCase()) {
        return refuse(HTTP_FORBIDDEN, 'REPO_NOT_ALLOWED', REPO_NOT_ALLOWED);
    }
    return rest;
}

/** gh's REST and GraphQL calls for the task's own repository, made with the repository-narrowed installation token. */
export const githubRoute: GatewayRoute = {
    id: 'github',
    resolve: async (request, attempt, deps) => {
        const readOnly = attempt.review || attempt.isReplay;
        if (readOnly && (request.path === GRAPHQL_PATH || !READ_METHODS.has(request.method))) {
            const message = attempt.review ? REVIEW_READ_ONLY : REPLAY_READ_ONLY;
            return refuse(HTTP_FORBIDDEN, ERROR_CODES.FORBIDDEN, message);
        }
        if (attempt.repo === null) return refuse(HTTP_FORBIDDEN, 'NO_REPO', NO_REPO);
        if (attempt.repo !== attempt.rootRepo) return refuse(HTTP_FORBIDDEN, 'REPO_NOT_ALLOWED', REPO_NOT_ALLOWED);
        const path = apiPathOf(request, attempt.repo);
        if (typeof path !== 'string') return path;
        const url = upstreamUrl(deps.github?.apiBaseUrl ?? DEFAULT_API_URL, { path, query: request.query });
        if (url === null) return refuse(HTTP_FORBIDDEN, 'PATH_NOT_ALLOWED', PATH_NOT_ALLOWED);
        if (!deps.github) return refuse(HTTP_CONFLICT, ERROR_CODES.GITHUB_UNAVAILABLE, NO_APP);
        const minted = await deps.github.mint(attempt.orgId, attempt.repo);
        if (minted === null) return refuse(HTTP_CONFLICT, ERROR_CODES.GITHUB_UNAVAILABLE, NO_APP);
        return { url, headers: { authorization: `Bearer ${minted.token}` } };
    },
};
