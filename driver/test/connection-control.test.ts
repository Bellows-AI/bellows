import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ControlChannel, createControlChannel } from '../src/control-channel.js';
import type { ArtifactRelay } from '../src/artifact-control.js';
import type { ConnectionRelay } from '../src/connection-control.js';

/**
 * The control channel's connection route: the agent's token — and only it — asks for a
 * connection its task lacks, `POST /connection {provider}`, and the answer is the board's.
 */
const TOKEN = 'tok';
const EXPORTER = 'tok-export';
const AGENT = 'tok-agent';

let server: Server;
let channel: ControlChannel;
let base: string;
let asked: string[];
let askedTargets: (string | undefined)[];
let published: string[];
let submitted: string[];

const relay: ConnectionRelay = {
    require: async (provider, target) => {
        asked.push(provider);
        askedTargets.push(target);
        return 'waiting';
    },
};

const artifactRelay: ArtifactRelay = {
    publish: async (input) => {
        published.push(input.name);
        return { kind: 'published', version: { id: 'v-1', name: input.name, version: 1 } };
    },
    submitResult: async (input) => {
        submitted.push(input.schema);
        return { kind: 'submitted' };
    },
};

beforeEach(async () => {
    asked = [];
    askedTargets = [];
    published = [];
    submitted = [];
    channel = createControlChannel();
    channel.open(TOKEN);
    channel.grantAgent(TOKEN, AGENT);
    channel.grantExporter(TOKEN, EXPORTER);
    channel.attachConnection(TOKEN, relay);
    channel.attachArtifact(TOKEN, artifactRelay);
    server = createServer((request, reply) => {
        const auth = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
        void channel
            .serve(request, reply, auth)
            .then((handled) => {
                if (!handled) reply.writeHead(404).end();
            })
            .catch(() => reply.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
});

function call(
    method: string,
    token: string,
    body?: string,
    path = '/connection'
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            `${base}${path}`,
            { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } },
            (res) => {
                let text = '';
                res.on('data', (chunk: Buffer) => {
                    text += chunk.toString();
                });
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
            }
        );
        req.on('error', reject);
        req.end(body);
    });
}

describe('POST /connection', () => {
    it("relays the agent token's ask to the board and answers what the board did", async () => {
        const answer = await call('POST', AGENT, JSON.stringify({ provider: 'jira' }));

        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.body)).toEqual({ answer: 'waiting' });
        expect(asked).toEqual(['jira']);
    });

    it('relays what the helper needs, and refuses one that is not a host-like string', async () => {
        const ok = await call('POST', AGENT, JSON.stringify({ provider: 'jira', target: 'b.example.net' }));
        expect(ok.status).toBe(200);
        expect(askedTargets).toEqual(['b.example.net']);
        for (const target of [7, '', 'a b', 'x'.repeat(300)]) {
            expect((await call('POST', AGENT, JSON.stringify({ provider: 'jira', target }))).status).toBe(400);
        }
        expect(asked).toEqual(['jira']);
    });

    it.each([
        ['the supervisor', TOKEN],
        ['the exporter', EXPORTER],
    ])("is not a door of %s's token", async (_who, token) => {
        expect((await call('POST', token, JSON.stringify({ provider: 'jira' }))).status).toBe(403);
        expect(asked).toEqual([]);
    });

    it('answers 401 for a token of no attempt, and does not serve a GET', async () => {
        expect((await call('POST', 'unknown', JSON.stringify({ provider: 'jira' }))).status).toBe(401);
        expect((await call('GET', AGENT)).status).toBe(404);
        expect(asked).toEqual([]);
    });

    it('answers 503 until the loop attaches a relay', async () => {
        channel.close(TOKEN);
        channel.open(TOKEN);
        channel.grantAgent(TOKEN, AGENT);
        expect((await call('POST', AGENT, JSON.stringify({ provider: 'jira' }))).status).toBe(503);
    });

    it('answers 413 to a body past the bound', async () => {
        expect((await call('POST', AGENT, JSON.stringify({ provider: 'jira', pad: 'x'.repeat(8192) }))).status).toBe(
            413
        );
        expect(asked).toEqual([]);
    });
});

describe('POST /artifact', () => {
    const fields = { key: 'k1', name: 'plan', mediaType: 'text/markdown', body: '# plan' };
    const post = (token: string, body: unknown) => call('POST', token, JSON.stringify(body), '/artifact');

    it("relays the agent token's document to the board and answers its version", async () => {
        const answer = await post(AGENT, fields);
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.body)).toEqual({ version: { id: 'v-1', name: 'plan', version: 1 } });
        expect(published).toEqual(['plan']);
    });

    it.each([
        ['the supervisor', TOKEN],
        ['the exporter', EXPORTER],
    ])("is not a door of %s's token", async (_who, token) => {
        expect((await post(token, fields)).status).toBe(403);
        expect(published).toEqual([]);
    });

    it('answers 401 for a token of no attempt, 400 for a malformed body, and does not serve a GET', async () => {
        expect((await post('unknown', fields)).status).toBe(401);
        expect((await post(AGENT, { ...fields, key: '' })).status).toBe(400);
        expect((await call('GET', AGENT, undefined, '/artifact')).status).toBe(404);
        expect(published).toEqual([]);
    });

    it('answers 503 until the loop attaches a relay', async () => {
        channel.close(TOKEN);
        channel.open(TOKEN);
        channel.grantAgent(TOKEN, AGENT);
        expect((await post(AGENT, fields)).status).toBe(503);
    });

    it('takes a body of a quarter megabyte and answers 413 past the bound', async () => {
        expect((await post(AGENT, { ...fields, body: 'x'.repeat(256 * 1024) })).status).toBe(200);
        expect((await post(AGENT, { ...fields, body: 'x'.repeat(1024 * 1024) })).status).toBe(413);
    });
});

describe('POST /result', () => {
    const fields = { schema: 'result/v1', payload: { summary: 'done' } };
    const post = (token: string, body: unknown) => call('POST', token, JSON.stringify(body), '/result');

    it("relays the agent token's result to the board and answers that it was kept", async () => {
        const answer = await post(AGENT, fields);
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.body)).toEqual({ submitted: true });
        expect(submitted).toEqual(['result/v1']);
    });

    it.each([
        ['the supervisor', TOKEN],
        ['the exporter', EXPORTER],
    ])("is not a door of %s's token", async (_who, token) => {
        expect((await post(token, fields)).status).toBe(403);
        expect(submitted).toEqual([]);
    });

    it('answers 401 for a token of no attempt, 400 for a malformed body, and does not serve a GET', async () => {
        expect((await post('unknown', fields)).status).toBe(401);
        expect((await post(AGENT, { schema: 'result/v1' })).status).toBe(400);
        expect((await call('GET', AGENT, undefined, '/result')).status).toBe(404);
        expect(submitted).toEqual([]);
    });

    it('answers 503 until the loop attaches a relay', async () => {
        channel.close(TOKEN);
        channel.open(TOKEN);
        channel.grantAgent(TOKEN, AGENT);
        expect((await post(AGENT, fields)).status).toBe(503);
    });
});

