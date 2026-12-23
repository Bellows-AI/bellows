import { isRecord } from '@factory-ai/core/contract';
import { JSON_CONTENT_TYPE } from '@factory-ai/core/contract';
import { jiraApiBase } from '@factory-ai/core/integrations';
import { readCapped } from './providers/oauth-http.js';

/**
 * The two Jira calls an organization connection's create and rotate make with a service account's scoped API
 * token: the site's cloud id (`/_edge/tenant_info`) and the account the token acts as (`/myself`). Only a 401 or
 * 403 is a rejected token and only a 404 an unknown site; every other answer is `unavailable`.
 */
export type CloudIdAnswer = { ok: true; cloudId: string } | { ok: false; reason: 'site-unknown' | 'unavailable' };
export type AccountAnswer = { ok: true; accountId: string } | { ok: false; reason: 'token-rejected' | 'unavailable' };

export interface JiraServiceAccountProbe {
    cloudIdOf(site: string): Promise<CloudIdAnswer>;
    accountOf(cloudId: string, email: string, token: string): Promise<AccountAnswer>;
}

const PROBE_DEADLINE_MS = 10_000;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

/** The Basic credential Atlassian takes for an API token. */
export const jiraBasicCredential = (email: string, token: string): string =>
    Buffer.from(`${email}:${token}`, 'utf8').toString('base64');

async function getJson(
    url: string,
    headers: Record<string, string>
): Promise<{ status: number; body: unknown } | null> {
    try {
        const res = await fetch(url, {
            headers: { accept: JSON_CONTENT_TYPE, ...headers },
            redirect: 'manual',
            signal: AbortSignal.timeout(PROBE_DEADLINE_MS),
        });
        const text = await readCapped(res);
        let body: unknown = null;
        try {
            body = JSON.parse(text);
        } catch {
            body = null;
        }
        return { status: res.status, body };
    } catch {
        return null;
    }
}

export function createJiraServiceAccountProbe(options: {
    apiOrigin: string;
    /** Tests point it at a fake; the board asks the site itself. */
    tenantInfoUrl?: (site: string) => string;
}): JiraServiceAccountProbe {
    const tenantInfoUrl = options.tenantInfoUrl ?? ((site: string) => `https://${site}/_edge/tenant_info`);
    return {
        async cloudIdOf(site) {
            const answer = await getJson(tenantInfoUrl(site), {});
            if (answer?.status === HTTP_NOT_FOUND) return { ok: false, reason: 'site-unknown' };
            const cloudId = isRecord(answer?.body) ? answer.body.cloudId : undefined;
            if (answer?.status !== HTTP_OK || typeof cloudId !== 'string' || cloudId === '') {
                return { ok: false, reason: 'unavailable' };
            }
            return { ok: true, cloudId };
        },
        async accountOf(cloudId, email, token) {
            const answer = await getJson(`${jiraApiBase(options.apiOrigin, cloudId)}/myself`, {
                authorization: `Basic ${jiraBasicCredential(email, token)}`,
            });
            if (answer?.status === HTTP_UNAUTHORIZED || answer?.status === HTTP_FORBIDDEN) {
                return { ok: false, reason: 'token-rejected' };
            }
            const accountId = isRecord(answer?.body) ? answer.body.accountId : undefined;
            if (answer?.status !== HTTP_OK || typeof accountId !== 'string' || accountId === '') {
                return { ok: false, reason: 'unavailable' };
            }
            return { ok: true, accountId };
        },
    };
}
