import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT, readLaneScript } from './fixtures/repo-files.js';

/** The script is plain JavaScript run by node; the test loads it the way `fake-model-endpoint.test.ts` loads its script. */
const { startTracker } = (await import(pathToFileURL(join(REPO_ROOT, 'scripts/fake-tracker-endpoint.mjs')).href)) as {
    startTracker(options: {
        jiraToken: string;
        linearToken: string;
        port: number;
    }): Promise<{ port: number; close(): void }>;
};

const ISSUE = ['LANE', 1].join('-');
const JIRA = 'lane-jira-token';
const LINEAR = 'lane-linear-token';
const closers: (() => void)[] = [];
afterEach(() => {
    for (const close of closers.splice(0)) close();
});

const start = async () => {
    const tracker = await startTracker({ jiraToken: JIRA, linearToken: LINEAR, port: 0 });
    closers.push(tracker.close);
    return `http://127.0.0.1:${tracker.port}`;
};
const jiraPath = (suffix: string) => `/ex/jira/lane-cloud/rest/api/3${suffix}`;
const graphql = (origin: string, token: string, query: string, variables: object) =>
    fetch(`${origin}/graphql`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
    });

describe('the tracker stand-in', () => {
    it('answers a Jira read and comment for the right token and refuses a wrong one', async () => {
        const origin = await start();
        const headers = { authorization: `Bearer ${JIRA}`, 'content-type': 'application/json' };
        const read = await fetch(`${origin}${jiraPath(`/issue/${ISSUE}`)}`, { headers });
        expect(read.status).toBe(200);
        expect(((await read.json()) as { key: string }).key).toBe(ISSUE);
        const wrong = await fetch(`${origin}${jiraPath(`/issue/${ISSUE}`)}`, {
            headers: { authorization: 'Bearer nope' },
        });
        expect(wrong.status).toBe(401);
        const created = await fetch(`${origin}${jiraPath(`/issue/${ISSUE}/comment`)}`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ body: {}, properties: [{ key: 'bellows-operation', value: { receipt: 'r1' } }] }),
        });
        expect(created.status).toBe(201);
        expect(typeof ((await created.json()) as { id: string }).id).toBe('string');
        const calls = (
            (await (await fetch(`${origin}/calls`)).json()) as {
                calls: { provider: string; method: string; authorization: string }[];
            }
        ).calls;
        expect(calls.map((c) => [c.provider, c.method, c.authorization])).toEqual([
            ['jira', 'GET', `Bearer ${JIRA}`],
            ['jira', 'GET', 'Bearer nope'],
            ['jira', 'POST', `Bearer ${JIRA}`],
        ]);
    });

    it('answers a Linear read, comment and reconcile read for the right token', async () => {
        const origin = await start();
        const id = '12345678-1234-4234-8234-123456789abc';
        const issue = await graphql(origin, LINEAR, 'query GetIssue($id: String!) { issue(id: $id) { id } }', {
            id: ISSUE,
        });
        expect(((await issue.json()) as { data: { issue: { identifier: string } } }).data.issue.identifier).toBe(ISSUE);
        const created = await graphql(
            origin,
            LINEAR,
            'mutation AddComment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }',
            { input: { id, issueId: ISSUE, body: 'hi' } }
        );
        expect(await created.json()).toEqual({ data: { commentCreate: { success: true, comment: { id } } } });
        const found = await graphql(origin, LINEAR, 'query Comment($id: String!) { comment(id: $id) { id } }', { id });
        expect(
            ((await found.json()) as { data: { comment: { issue: { identifier: string } } } }).data.comment.issue
                .identifier
        ).toBe(ISSUE);
        const calls = ((await (await fetch(`${origin}/calls`)).json()) as { calls: { op: string }[] }).calls;
        expect(calls.map((c) => c.op)).toEqual(['GetIssue', 'AddComment', 'Comment']);
    });

    it('is wired into the question round trip phase', () => {
        const phase = readLaneScript('scripts/lanes/jobs/question-round-trip.sh');
        expect(phase).toContain('connection_gateway_lane() {');
        expect(phase).toContain('connection_gateway_lane jira');
        expect(phase).toContain('connection_gateway_lane linear');
        expect(phase).toContain('GATEWAY_EXTRA_ENV=(');
        const lane = readLaneScript('scripts/test-jobs.sh');
        for (const name of ['TRACKER_PORT=$((PORT + 9))', 'LANE_BOARD_ENV=(', 'GATEWAY_EXTRA_ENV=(']) {
            expect(lane).toContain(name);
        }
    });
});
