/**
 * The routes an agent token (`agt_`) may reach: nothing by default. A route module calls `allowAgentTokenRoute` for
 * each of its routes, inside its plugin next to the `app.get` or `app.post` it allows, so the allowance exists
 * exactly when the route does. The hook also requires the path `:id` to be the token's agent UUID (plugin.ts,
 * `resolveAgentToken`), so a registered route is never reachable for another agent or by slug.
 */
const ALLOWED = new Set<string>();

const UNDER_AGENT = /^\/api\/agents\/:id(\/|$)/;

const keyOf = (method: string, pattern: string): string => `${method} ${pattern}`;

/** Registers `method pattern`; returns the function that removes it (tests). Throws outside `/api/agents/:id`. */
export function allowAgentTokenRoute(method: string, pattern: string): () => void {
    if (!UNDER_AGENT.test(pattern) || pattern === '/api/agents/:id') {
        throw new Error('agent token routes must sit under /api/agents/:id');
    }
    const key = keyOf(method.toUpperCase(), pattern);
    ALLOWED.add(key);
    return () => {
        ALLOWED.delete(key);
    };
}

/** HEAD rides the GET entry, as Fastify's auto-created HEAD route does. */
export const agentTokenAllowed = (method: string, pattern: string): boolean =>
    ALLOWED.has(keyOf(method === 'HEAD' ? 'GET' : method, pattern));
