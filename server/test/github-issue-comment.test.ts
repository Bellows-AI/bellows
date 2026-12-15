import { replyMarker } from '@factory-ai/core/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { createIssueCommentClient, GitHubCommentError, type CommentErrorKind } from '../src/github/issue-comment.js';
import { startFakeGitHub, type FakeGitHub } from './fake-github-comments.js';

const WANTED = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const REPO = 'acme/api';

let fake: FakeGitHub | undefined;
afterEach(async () => {
    await fake?.close();
    fake = undefined;
});

async function setup() {
    fake = await startFakeGitHub();
    return { fake, client: createIssueCommentClient({ apiUrl: fake.url, tokens: { get: async () => 'test-token' } }) };
}

async function kindOf(call: () => Promise<unknown>): Promise<GitHubCommentError> {
    try {
        await call();
    } catch (e) {
        expect(e).toBeInstanceOf(GitHubCommentError);
        return e as GitHubCommentError;
    }
    throw new Error('the call did not reject');
}

describe('issue comment client', () => {
    it('creates, reads and updates an issue comment', async () => {
        const { fake, client } = await setup();
        const created = await client.create(REPO, 7, 'hello');
        expect(created).toMatchObject({ id: '1001', body: 'hello', botAuthored: true });
        expect(created.url).toBe(`${fake.url}/acme/api/issues/7#issuecomment-1001`);
        expect(await client.read(REPO, created.id)).toMatchObject({ id: '1001', url: created.url, body: 'hello' });
        expect(await client.update(REPO, created.id, 'changed')).toMatchObject({ id: '1001', body: 'changed' });
        expect(await client.read(REPO, '9999')).toBeNull();

        expect(fake.requests.slice(0, 3).map((r) => `${r.method} ${r.path}`)).toEqual([
            'POST /repos/acme/api/issues/7/comments',
            'GET /repos/acme/api/issues/comments/1001',
            'PATCH /repos/acme/api/issues/comments/1001',
        ]);
        for (const r of fake.requests) {
            expect(r.headers.authorization).toBe('Bearer test-token');
            expect(r.headers['user-agent']).toBeTruthy();
        }
    });

    it('finds the bot comment carrying the marker across pages', async () => {
        const { fake, client } = await setup();
        for (let i = 0; i < 120; i += 1) fake.seed(REPO, 7, { body: `earlier ${i}`, userType: 'Bot' });
        fake.seed(REPO, 7, { body: replyMarker(WANTED, 1), userType: 'User' });
        fake.seed(REPO, 7, { body: replyMarker(OTHER, 1), userType: 'Bot' });
        const wanted = fake.seed(REPO, 7, { body: `${replyMarker(WANTED, 2)}\nbody`, userType: 'Bot' });
        const since = '2026-12-13T10:00:00.000Z';

        const found = await client.findMarked(REPO, 7, { invocationId: WANTED, since });
        expect(found?.id).toBe(String(wanted.id));
        const lists = fake.requests.filter((r) => r.method === 'GET');
        expect(lists.map((r) => r.query.page)).toEqual(['1', '2']);
        for (const r of lists) expect(r.query).toMatchObject({ per_page: '100', since });

        expect(
            await client.findMarked(REPO, 7, { invocationId: '33333333-3333-4333-8333-333333333333', since })
        ).toBeNull();
    });

    it('classifies every failure the comments API can answer', async () => {
        const { fake, client } = await setup();
        const cases: Array<[() => void, 'read' | 'update', CommentErrorKind, number | null]> = [
            [() => fake.failNext('update', { status: 404 }), 'update', 'not_found', null],
            [() => fake.failNext('update', { status: 410 }), 'update', 'not_found', null],
            [() => fake.failNext('read', { status: 403 }), 'read', 'forbidden', null],
            [
                () => fake.failNext('read', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
                'read',
                'rate_limited',
                null,
            ],
            [
                () => fake.failNext('read', { status: 429, headers: { 'retry-after': '7' } }),
                'read',
                'rate_limited',
                7000,
            ],
            [() => fake.failNext('read', { status: 401 }), 'read', 'credential', null],
            [() => fake.failNext('read', { status: 422 }), 'read', 'refused', null],
            [() => fake.failNext('read', { status: 502 }), 'read', 'upstream', null],
            [() => fake.dropNext('read'), 'read', 'transport', null],
        ];
        for (const [script, call, kind, retryAfterMs] of cases) {
            script();
            const error = await kindOf(() =>
                call === 'read' ? client.read(REPO, '1001') : client.update(REPO, '1001', 'x')
            );
            expect(error.kind, `${call} ${kind}`).toBe(kind);
            if (retryAfterMs !== null) expect(error.retryAfterMs).toBe(retryAfterMs);
        }
    });

    it('rejects a scan that never reaches the last page', async () => {
        const { fake, client } = await setup();
        for (let i = 0; i < 1000; i += 1) fake.seed(REPO, 7, { body: `bot ${i}`, userType: 'Bot' });
        const error = await kindOf(() =>
            client.findMarked(REPO, 7, { invocationId: WANTED, since: '2026-12-13T10:00:00.000Z' })
        );
        expect(error.kind).toBe('incomplete');
    });
});
