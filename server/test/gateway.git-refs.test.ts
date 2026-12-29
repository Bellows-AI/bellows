import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitRoute } from '../src/gateway/routes/git.js';
import {
    attemptsFor,
    GATEWAY_TEST_ATTEMPT,
    GATEWAY_TEST_TOKEN,
    type GatewayHarness,
    startGatewayApp,
    startUpstream,
    type TestUpstream,
} from './helpers-gateway.js';

const ATTEMPT = { ...GATEWAY_TEST_ATTEMPT, repo: 'octo/repo', rootRepo: 'octo/repo' };
const TOKEN_HEADER = { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN };
const MINTED = 'ghs_minted_1';
const PUSH_PATH = '/git/github.com/octo/repo.git/git-receive-pack';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const PKT_HEADER_BYTES = 4;
const HEX = 16;
const OVERSIZE_BYTES = 70_000;
const RACE_TIMEOUT_MS = 5000;

const pkt = (line: string): Buffer =>
    Buffer.from((line.length + PKT_HEADER_BYTES).toString(HEX).padStart(PKT_HEADER_BYTES, '0') + line, 'latin1');
const FLUSH = Buffer.from('0000');
const NEW = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const ZERO = '0'.repeat(40);
const PACK = Buffer.from('PACK-bytes');
const command = (ref: string, newId = NEW, caps = '\0 report-status') => pkt(`${OLD} ${newId} ${ref}${caps}`);
const push = (...parts: Buffer[]) => Buffer.concat([...parts, FLUSH, PACK]);

const mint = vi.fn(async () => ({
    token: MINTED,
    expiresAt: '2099-01-01T00:00:00Z',
    permissions: {},
    repositories: ['repo'],
}));

const opened: { close(): Promise<void> }[] = [];
const track = <T extends { close(): Promise<void> }>(thing: T): T => {
    opened.push(thing);
    return thing;
};
afterEach(async () => {
    await Promise.all(opened.splice(0).map((thing) => thing.close()));
    mint.mockClear();
});

async function setup(
    attempt = ATTEMPT,
    gitBaseUrl?: string
): Promise<{ gateway: GatewayHarness; upstream: TestUpstream }> {
    const upstream = track(await startUpstream((_req, res) => void res.end('ok')));
    const gateway = track(
        await startGatewayApp({
            routes: [gitRoute],
            attemptOfGatewayToken: attemptsFor({ [GATEWAY_TEST_TOKEN]: attempt }),
            routeDeps: { github: { mint, gitBaseUrl: gitBaseUrl ?? upstream.url } },
        })
    );
    return { gateway, upstream };
}

const post = (gateway: GatewayHarness, body: Buffer | undefined, headers: Record<string, string> = {}) =>
    fetch(`${gateway.url}${PUSH_PATH}`, {
        method: 'POST',
        headers: { ...TOKEN_HEADER, ...headers },
        ...(body ? { body } : {}),
    });
const codeOf = async (response: Response) => ((await response.json()) as { code: string }).code;

describe('gateway git push policy', () => {
    it('forwards branch creates and updates byte-identical', async () => {
        const { gateway, upstream } = await setup();
        const body = Buffer.concat([
            pkt(`shallow ${NEW}`),
            command('refs/heads/factory/abc', NEW),
            command('refs/heads/feature/x', NEW, ''),
            FLUSH,
            PACK,
        ]);
        const response = await post(gateway, body, { 'content-type': 'application/x-git-receive-pack-request' });
        expect(response.status).toBe(HTTP_OK);
        expect(upstream.requests).toHaveLength(1);
        expect(upstream.requests[0]?.body).toBe(body.toString('latin1'));
        expect(upstream.requests[0]?.headers.authorization).toBe(
            `Basic ${Buffer.from(`x-access-token:${MINTED}`).toString('base64')}`
        );
    });

    it('refuses a delete, a tag, a foreign ref or an invalid branch name', async () => {
        const { gateway, upstream } = await setup();
        const bodies = [
            push(command('refs/heads/feature/x', ZERO)),
            push(command('refs/tags/v1')),
            push(command('refs/notes/x')),
            push(command('refs/heads/a..b')),
            push(command('refs/heads/factory/abc'), command('refs/tags/v1')),
        ];
        for (const body of bodies) {
            const response = await post(gateway, body, { 'content-type': 'application/x-git-receive-pack-request' });
            expect(response.status).toBe(HTTP_FORBIDDEN);
            expect(await codeOf(response)).toBe('FORBIDDEN');
        }
        expect(upstream.requests).toEqual([]);
    });

    it('lets a review fetch and never push', async () => {
        const { gateway, upstream } = await setup({ ...ATTEMPT, review: true });
        const refs = await fetch(`${gateway.url}/git/github.com/octo/repo.git/info/refs?service=git-receive-pack`, {
            headers: TOKEN_HEADER,
        });
        expect(refs.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(refs)).toBe('FORBIDDEN');
        const pushed = await post(gateway, push(command('refs/heads/factory/abc')));
        expect(pushed.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(pushed)).toBe('FORBIDDEN');
        expect(upstream.requests).toEqual([]);
        const fetched = await fetch(`${gateway.url}/git/github.com/octo/repo.git/info/refs?service=git-upload-pack`, {
            headers: TOKEN_HEADER,
        });
        expect(fetched.status).toBe(HTTP_OK);
    });

    it('lets a replay fetch and never push', async () => {
        const { gateway, upstream } = await setup({ ...ATTEMPT, isReplay: true });
        const refs = await fetch(`${gateway.url}/git/github.com/octo/repo.git/info/refs?service=git-receive-pack`, {
            headers: TOKEN_HEADER,
        });
        expect(refs.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(refs)).toBe('FORBIDDEN');
        const pushed = await post(gateway, push(command('refs/heads/factory/abc')));
        expect(pushed.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(pushed)).toBe('FORBIDDEN');
        expect(upstream.requests).toEqual([]);
        const fetched = await fetch(`${gateway.url}/git/github.com/octo/repo.git/info/refs?service=git-upload-pack`, {
            headers: TOKEN_HEADER,
        });
        expect(fetched.status).toBe(HTTP_OK);
    });

    it('lets a read-only run fetch and never push', async () => {
        const { gateway, upstream } = await setup({ ...ATTEMPT, readOnlyRun: true });
        const refs = await fetch(`${gateway.url}/git/github.com/octo/repo.git/info/refs?service=git-receive-pack`, {
            headers: TOKEN_HEADER,
        });
        expect([refs.status, await codeOf(refs)]).toEqual([HTTP_FORBIDDEN, 'FORBIDDEN']);
        const pushed = await post(gateway, push(command('refs/heads/factory/abc')));
        expect([pushed.status, await codeOf(pushed)]).toEqual([HTTP_FORBIDDEN, 'FORBIDDEN']);
        expect(upstream.requests).toEqual([]);
        const fetched = await fetch(`${gateway.url}/git/github.com/octo/repo.git/info/refs?service=git-upload-pack`, {
            headers: TOKEN_HEADER,
        });
        expect(fetched.status).toBe(HTTP_OK);
    });

    it('refuses a malformed, compressed or oversize command list', async () => {
        const { gateway, upstream } = await setup();
        const valid = push(command('refs/heads/factory/abc'));
        const type = { 'content-type': 'application/x-git-receive-pack-request' };
        const bad: [Buffer | undefined, Record<string, string>][] = [
            [Buffer.alloc(0), type],
            [Buffer.from('zzzzrest'), type],
            [push(pkt('not a command')), type],
            [
                Buffer.concat([pkt(`${OLD} ${NEW} refs/heads/factory/abc\0 x`), Buffer.alloc(OVERSIZE_BYTES, 0x61)]),
                type,
            ],
            [Buffer.concat([pkt('x'.repeat(OVERSIZE_BYTES - 100)), FLUSH]), type],
            [Buffer.concat([command('refs/heads/factory/abc')]), type],
            [undefined, {}],
            [valid, { ...type, 'content-encoding': 'gzip' }],
        ];
        for (const [body, headers] of bad) {
            const response = await post(gateway, body, headers);
            expect(response.status).toBe(HTTP_BAD_REQUEST);
            expect(await codeOf(response)).toBe('BAD_BODY');
        }
        const cert = await post(gateway, push(pkt('push-cert\0 report-status')), type);
        expect(cert.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(cert)).toBe('FORBIDDEN');
        expect(upstream.requests).toEqual([]);
    });

    it('aborts the upstream push when the client leaves mid-body', async () => {
        let markReceived: () => void = () => {};
        let markClosed: () => void = () => {};
        const received = new Promise<void>((resolve) => {
            markReceived = resolve;
        });
        const closed = new Promise<void>((resolve) => {
            markClosed = resolve;
        });
        const silent = track(
            await new Promise<{ close(): Promise<void>; url: string }>((resolve) => {
                const server = createServer((request, response) => {
                    request.once('data', markReceived);
                    request.on('error', () => {});
                    response.on('close', markClosed);
                });
                server.listen(0, '127.0.0.1', () => {
                    resolve({
                        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
                        close: () =>
                            new Promise<void>((done) => {
                                server.closeAllConnections();
                                server.close(() => done());
                            }),
                    });
                });
            })
        );
        const { gateway } = await setup(ATTEMPT, silent.url);
        const req = httpRequest(`${gateway.url}${PUSH_PATH}`, {
            method: 'POST',
            headers: { ...TOKEN_HEADER, 'content-type': 'application/x-git-receive-pack-request' },
        });
        req.on('error', () => {});
        req.write(push(command('refs/heads/factory/abc')));
        const timeout = (label: string) =>
            new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(label)), RACE_TIMEOUT_MS));
        await Promise.race([received, timeout('upstream never received the head')]);
        req.destroy();
        await Promise.race([closed, timeout('upstream call was not aborted')]);
        const logged = gateway.logs.everything();
        expect(logged).not.toContain(MINTED);
    });
});
