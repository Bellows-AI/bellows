import { ERROR_CODES } from '@factory-ai/core/contract';
import { pushGuard } from '../git-pkt.js';
import { type GatewayRefusal, type GatewayRequest, type GatewayRoute, upstreamUrl } from '../gateway-route.js';

const HTTP_NOT_FOUND = 404;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_BAD_REQUEST = 400;
const SMART_HTTP_PATH =
    /^\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

type Service = 'git-upload-pack' | 'git-receive-pack';

export interface GitCall {
    owner: string;
    repo: string;
    endpoint: 'info/refs' | Service;
    service: Service;
}

const isService = (value: string | null): value is Service =>
    value === 'git-upload-pack' || value === 'git-receive-pack';

/** The smart-HTTP call a request is, or null for any other method, path or service. */
export function parseGitCall({
    method,
    path,
    query,
}: Pick<GatewayRequest, 'method' | 'path' | 'query'>): GitCall | null {
    const found = SMART_HTTP_PATH.exec(path);
    if (!found) return null;
    const [, owner = '', repo = '', endpoint = ''] = found;
    if (endpoint === 'info/refs') {
        const service = new URLSearchParams(query).get('service');
        return method === 'GET' && isService(service) ? { owner, repo, endpoint, service } : null;
    }
    return method === 'POST' && isService(endpoint) ? { owner, repo, endpoint, service: endpoint } : null;
}

const refuse = (status: number, code: string, message: string): GatewayRefusal => ({
    refused: true,
    status,
    code,
    message,
});

/**
 * Git smart-HTTP for the attempt's own repository, authenticated upstream with an installation token the gateway
 * mints and never shows. Prefix `/git`; the client's remote is `<gateway>/git/github.com/<owner>/<repo>.git`.
 */
export const gitRoute: GatewayRoute = {
    id: 'git',
    async resolve(request, attempt, deps) {
        const call = parseGitCall(request);
        if (!call) return refuse(HTTP_NOT_FOUND, ERROR_CODES.NOT_FOUND, 'The gateway serves git smart-HTTP only.');
        const repo = attempt.repo;
        if (
            repo === null ||
            repo !== attempt.rootRepo ||
            `${call.owner}/${call.repo}`.toLowerCase() !== repo.toLowerCase()
        ) {
            return refuse(
                HTTP_FORBIDDEN,
                ERROR_CODES.CONNECTION_NOT_AUTHORIZED,
                'This task may use git for its own repository only.'
            );
        }
        const pushing = call.service === 'git-receive-pack';
        if (pushing && (attempt.review || attempt.isReplay)) {
            return refuse(
                HTTP_FORBIDDEN,
                ERROR_CODES.FORBIDDEN,
                attempt.isReplay ? 'A replay may fetch but not push.' : 'A review may fetch but not push.'
            );
        }
        if (pushing && call.endpoint === 'git-receive-pack' && request.headers['content-encoding']) {
            return refuse(HTTP_BAD_REQUEST, ERROR_CODES.BAD_BODY, 'A push body must not be compressed.');
        }
        const noGithub = refuse(
            HTTP_CONFLICT,
            ERROR_CODES.GITHUB_UNAVAILABLE,
            'This gateway holds no GitHub installation for the task, so it serves no git.'
        );
        if (!deps.github) return noGithub;
        const minted = await deps.github.mint(attempt.orgId, repo);
        if (minted === null) return noGithub;
        const url = upstreamUrl(deps.github.gitBaseUrl, {
            path: `/${repo}.git/${call.endpoint}`,
            query: request.query,
        });
        if (!url) return refuse(HTTP_BAD_REQUEST, ERROR_CODES.BAD_BODY, 'The git path is not allowed.');
        const basic = Buffer.from(`x-access-token:${minted.token}`).toString('base64');
        return {
            url,
            headers: { authorization: `Basic ${basic}` },
            ...(call.endpoint === 'git-receive-pack' ? { guardBody: pushGuard } : {}),
        };
    },
};
