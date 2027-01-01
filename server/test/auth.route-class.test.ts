import { describe, expect, it } from 'vitest';
import { ROUTE_CLASSES, classOf, grantedScopes, roleOf } from '../src/route-class.js';

// "Every registered human route is classified" lives in auth.enforcement.test.ts, which already records the full app's
// routes; a second file mocking fastify beside it would share a module cache and see none of them.
describe('the route classes (what a scoped caller may do)', () => {
    it('has one row per method and pattern', () => {
        const keys = ROUTE_CLASSES.map(([method, pattern]) => `${method} ${pattern}`);
        expect(new Set(keys).size).toBe(keys.length);
    });

    it('reads are GETs and the dry-run POST; the rest is write; HEAD rides GET', () => {
        expect(classOf('GET', '/api/jobs')).toBe('read');
        expect(classOf('HEAD', '/api/jobs')).toBe('read');
        expect(classOf('POST', '/api/jobs')).toBe('write');
        expect(classOf('POST', '/api/jobs/preflight')).toBe('read');
        expect(classOf('GET', '/api/integrations/:provider/callback')).toBe('none');
        expect(classOf('POST', '/api/tokens')).toBe('none');
        expect(classOf('GET', '/api/connections')).toBe('read');
        expect(classOf('POST', '/api/jobs/:id/connections')).toBe('write');
        expect(classOf('DELETE', '/api/connections/:id')).toBe('none');
        expect(classOf('GET', '/api/no-such-route')).toBeUndefined();
        expect(classOf('PATCH', '/api/jobs')).toBeUndefined();
    });

    it('every row names the role it needs, and a GET or dry run never needs more than its writes', () => {
        for (const row of ROUTE_CLASSES) expect(['member', 'admin', 'operator']).toContain(row[3]);
        expect(roleOf('GET', '/api/jobs')).toBe('member');
        expect(roleOf('HEAD', '/api/tokens/org')).toBe('admin');
        expect(roleOf('GET', '/api/no-such-route')).toBeUndefined();
    });

    it('classifies the replay routes as member routes', () => {
        expect(classOf('GET', '/api/replays')).toBe('read');
        expect(classOf('GET', '/api/replays/:id')).toBe('read');
        expect(classOf('POST', '/api/replays')).toBe('write');
        expect(classOf('POST', '/api/replays/:id/verdicts')).toBe('write');
        for (const [method, pattern] of [
            ['GET', '/api/replays'],
            ['GET', '/api/replays/:id'],
            ['POST', '/api/replays'],
            ['POST', '/api/replays/:id/verdicts'],
        ] as const) {
            expect(roleOf(method, pattern)).toBe('member');
        }
    });

    it('agent reads are member reads and agent writes are admin writes', () => {
        for (const pattern of ['/api/agents', '/api/agents/:id']) {
            expect(classOf('GET', pattern)).toBe('read');
            expect(roleOf('GET', pattern)).toBe('member');
        }
        for (const [method, pattern] of [
            ['POST', '/api/agents'],
            ['PUT', '/api/agents/:id'],
            ['PATCH', '/api/agents/:id'],
            ['DELETE', '/api/agents/:id'],
        ] as const) {
            expect(classOf(method, pattern)).toBe('write');
            expect(roleOf(method, pattern)).toBe('admin');
        }
    });

    it('agent invoke is a member write and invocation reads are member reads', () => {
        expect(classOf('POST', '/api/agents/:id/invoke')).toBe('write');
        expect(roleOf('POST', '/api/agents/:id/invoke')).toBe('member');
        for (const pattern of ['/api/agents/:id/invocations', '/api/agents/:id/invocations/:invocationId']) {
            expect(classOf('GET', pattern)).toBe('read');
            expect(roleOf('GET', pattern)).toBe('member');
        }
    });

    it('agent token routes are admin credential routes', () => {
        for (const [method, pattern] of [
            ['GET', '/api/agents/:id/tokens'],
            ['POST', '/api/agents/:id/tokens'],
            ['POST', '/api/agents/:id/tokens/:tokenId/revoke'],
        ] as const) {
            expect(classOf(method, pattern)).toBe('none');
            expect(roleOf(method, pattern)).toBe('admin');
        }
    });

    it('agent trigger reads are member reads and writes are admin writes', () => {
        expect(classOf('GET', '/api/agents/:id/triggers')).toBe('read');
        expect(roleOf('GET', '/api/agents/:id/triggers')).toBe('member');
        for (const [method, pattern] of [
            ['POST', '/api/agents/:id/triggers'],
            ['PUT', '/api/agents/:id/triggers/:triggerId'],
            ['DELETE', '/api/agents/:id/triggers/:triggerId'],
        ] as const) {
            expect(classOf(method, pattern)).toBe('write');
            expect(roleOf(method, pattern)).toBe('admin');
        }
    });

    it('agent connection delegation is an admin write and its list a member read', () => {
        expect(classOf('GET', '/api/agents/:id/connections')).toBe('read');
        expect(roleOf('GET', '/api/agents/:id/connections')).toBe('member');
        for (const method of ['PUT', 'DELETE'] as const) {
            expect(classOf(method, '/api/agents/:id/connections/:connectionId')).toBe('write');
            expect(roleOf(method, '/api/agents/:id/connections/:connectionId')).toBe('admin');
        }
    });

    // The whole admin surface, pinned: a state-changing org route reachable by a plain member is the class this
    // guards against, so a new org-wide write must be added here on purpose, never by default.
    it('admin is exactly the org-wide administration: tokens, org env, members, executors, skills, subscriptions', () => {
        const admin = ROUTE_CLASSES.filter((row) => row[3] === 'admin').map(
            ([method, pattern]) => `${method} ${pattern}`
        );
        expect(admin.sort()).toEqual(
            [
                'DELETE /api/agents/:id',
                'DELETE /api/agents/:id/connections/:connectionId',
                'DELETE /api/agents/:id/triggers/:triggerId',
                'PATCH /api/agents/:id',
                'POST /api/agents',
                'POST /api/agents/:id/triggers',
                'PUT /api/agents/:id',
                'PUT /api/agents/:id/connections/:connectionId',
                'PUT /api/agents/:id/triggers/:triggerId',
                'DELETE /api/org/executors/:id',
                'DELETE /api/org/executors/default',
                'DELETE /api/org/notification-subscriptions/:id',
                'DELETE /api/org/skills/:id',
                'DELETE /api/org/subagents/:id',
                'DELETE /api/org/members/:userId',
                'DELETE /api/org/members/removed/:userId',
                'GET /api/audit',
                'GET /api/org/export',
                'PUT /api/org/delegation',
                'GET /api/org/members',
                'GET /api/org/members/invitations',
                'GET /api/org/members/removed',
                'GET /api/agents/:id/tokens',
                'GET /api/tokens/org',
                'POST /api/connections/organization',
                'PUT /api/connections/organization/:id',
                'POST /api/org/executors',
                'POST /api/org/executors/:id/scope',
                'POST /api/org/executors/:id/suspension',
                'POST /api/org/notification-subscriptions',
                'POST /api/org/notification-subscriptions/:id/test',
                'POST /api/org/skills',
                'POST /api/org/skills/:id/versions',
                'POST /api/org/subagents',
                'POST /api/agents/:id/tokens',
                'POST /api/agents/:id/tokens/:tokenId/revoke',
                'POST /api/tokens/org',
                'POST /api/tokens/org/:id/revoke',
                'DELETE /api/env/org/vars/:name',
                'PUT /api/env/org',
                'PUT /api/env/org/vars',
                'PUT /api/env/org/vars/:name',
                'PUT /api/env/repo',
                'PUT /api/org/executors/:id',
                'PUT /api/org/executors/default',
                'PUT /api/org/members/:userId/role',
                'PUT /api/org/notification-subscriptions/:id',
                'PUT /api/org/skills/:id/enabled',
                'PUT /api/org/skills/builtin/:name/enabled',
                'PUT /api/org/subagents/:id',
                'PUT /api/org/subagents/:id/enabled',
            ].sort()
        );
    });

    // The provider setup names its scope in the body: the class admits a member, the handler refuses a member's org save.
    it('the provider setup and the key check are browser acts a member may make', () => {
        for (const path of ['/api/provider-connections/setup', '/api/provider-connections/verify']) {
            expect(classOf('POST', path)).toBe('none');
            expect(roleOf('POST', path)).toBe('member');
        }
    });

    // Provider connections hold a stored provider key: the list is metadata (a read), every write
    // and every spend of the stored key is a browser act no scoped grant may make.
    it('provider connections list as a read and keep their writes and discovery class none', () => {
        expect(classOf('GET', '/api/provider-connections')).toBe('read');
        expect(roleOf('GET', '/api/provider-connections')).toBe('member');
        expect(classOf('GET', '/api/provider-connections/:id/models')).toBe('none');
        expect(classOf('POST', '/api/provider-connections')).toBe('none');
        expect(classOf('POST', '/api/provider-connections/:id/deactivation')).toBe('none');
        expect(classOf('DELETE', '/api/provider-connections/:id/deactivation')).toBe('none');
        expect(classOf('POST', '/api/provider-connections/:id/move-and-remove')).toBe('none');
        expect(classOf('PUT', '/api/provider-connections/:id')).toBe('none');
        expect(classOf('DELETE', '/api/provider-connections/:id')).toBe('none');
        expect(roleOf('POST', '/api/provider-connections')).toBe('member');
        expect(roleOf('DELETE', '/api/provider-connections/:id')).toBe('member');
    });

    // The operator spans every organization: its rows are pinned the same way, and none is reachable by a scoped grant.
    it('operator is exactly the organization status, delete, invite and driver credential surface, and never a scoped route', () => {
        const operator = ROUTE_CLASSES.filter((row) => row[3] === 'operator');
        expect(operator.map(([method, pattern]) => `${method} ${pattern}`).sort()).toEqual(
            [
                'GET /api/operator/driver-credentials',
                'POST /api/operator/driver-credentials',
                'POST /api/operator/driver-credentials/:id/revoke',
                'POST /api/operator/driver-credentials/:id/rotate',
                'POST /api/operator/invites',
                'GET /api/operator/orgs',
                'GET /api/operator/orgs/:id',
                'POST /api/operator/orgs/:id/activate',
                'POST /api/operator/orgs/:id/delete',
                'POST /api/operator/orgs/:id/refuse',
                'POST /api/operator/orgs/:id/suspend',
            ].sort()
        );
        expect(operator.every(([, , cls]) => cls === 'none')).toBe(true);
    });

    it('grantedScopes keeps only scopes the board knows', () => {
        expect(grantedScopes(['read', 'factory:write', 'factory:read'])).toEqual(['factory:read', 'factory:write']);
        expect(grantedScopes([])).toEqual([]);
    });
});
