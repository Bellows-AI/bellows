import { LINEAR_OPERATIONS } from '@factory-ai/core/integrations';
import { upstreamUrl } from '../gateway-route.js';
import { connectionRoute } from './connection-route.js';

/** The reconcile read of the runner's Linear helper, which core's operation table does not list. */
const HELPER_COMMENT_READ = ['comment', ['read']] as const;

/** Linear's one GraphQL endpoint: `POST /graphql` with no query string goes upstream. */
export const linearRoute = connectionRoute({
    id: 'linear',
    scopes: new Map<string, readonly string[]>([
        ...Object.entries(LINEAR_OPERATIONS).map(([name, operation]) => [name, operation.requiredScopes] as const),
        HELPER_COMMENT_READ,
    ]),
    upstream: (apiBase, _resource, request) =>
        request.method === 'POST' && request.path === '/graphql' && request.query === ''
            ? upstreamUrl(apiBase, { path: '', query: '' })
            : null,
});
