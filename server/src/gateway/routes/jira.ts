import { JIRA_OPERATIONS } from '@factory-ai/core/integrations';
import { upstreamUrl } from '../gateway-route.js';
import { connectionRoute } from './connection-route.js';

/** Jira Cloud for the task's bound site: only `/ex/jira/<bound cloud id>/rest/api/3/...` goes upstream. */
export const jiraRoute = connectionRoute({
    id: 'jira',
    scopes: new Map<string, readonly string[]>(
        Object.entries(JIRA_OPERATIONS).map(([name, operation]) => [name, operation.requiredScopes] as const)
    ),
    upstream: (apiBase, resource, request) =>
        request.path.startsWith(`/ex/jira/${encodeURIComponent(resource)}/rest/api/3/`)
            ? upstreamUrl(new URL(apiBase).origin, request)
            : null,
});
