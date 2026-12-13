import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Recorded, Reply } from './fake-discord.js';

export type CommentOp = 'list' | 'create' | 'read' | 'update';

export interface FakeComment {
    id: number;
    html_url: string;
    body: string;
    user: { type: string; login: string };
}

export interface FakeGitHub {
    /** `http://127.0.0.1:<port>`: the client's apiUrl. */
    url: string;
    requests: Recorded[];
    comments(repo: string, number: number): FakeComment[];
    seed(repo: string, number: number, comment: { body: string; userType?: string }): FakeComment;
    /** Answers the next `times` calls of `op` with `reply`, before any storage effect. */
    failNext(op: CommentOp, reply: Reply, times?: number): void;
    /** Destroys the socket of the next call of `op`. */
    dropNext(op: CommentOp): void;
    /** The next call of `op` gets its headers and no end of body. */
    hangNext(op: CommentOp): void;
    close(): Promise<void>;
}

const JSON_HEADERS = { 'content-type': 'application/json' };
const FIRST_ID = 1001;
const DEFAULT_PAGE_SIZE = 30;
const HTTP_CREATED = 201;

function opOf(method: string, path: string): CommentOp | null {
    const collection = /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(path);
    const single = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(path);
    if (collection && method === 'GET') return 'list';
    if (collection && method === 'POST') return 'create';
    if (single && method === 'GET') return 'read';
    if (single && method === 'PATCH') return 'update';
    return null;
}

/** A `node:http` server on `127.0.0.1:0` that stores issue comments and answers the issue-comments API. */
export async function startFakeGitHub(): Promise<FakeGitHub> {
    const requests: Recorded[] = [];
    const sockets = new Set<Socket>();
    const threads = new Map<string, FakeComment[]>();
    const byId = new Map<number, FakeComment>();
    const scripted = new Map<CommentOp, Array<Reply | 'drop'>>();
    let nextId = FIRST_ID;
    let base = '';

    const threadOf = (repo: string, number: number) => {
        const key = `${repo}#${number}`;
        let list = threads.get(key);
        if (!list) {
            list = [];
            threads.set(key, list);
        }
        return list;
    };
    const store = (repo: string, number: number, body: string, userType = 'Bot'): FakeComment => {
        const id = nextId++;
        const comment: FakeComment = {
            id,
            html_url: `${base}/${repo}/issues/${number}#issuecomment-${id}`,
            body,
            user: { type: userType, login: userType === 'Bot' ? 'bellows[bot]' : 'someone' },
        };
        threadOf(repo, number).push(comment);
        byId.set(id, comment);
        return comment;
    };
    const queue = (op: CommentOp, entry: Reply | 'drop', times: number) => {
        const list = scripted.get(op) ?? [];
        for (let i = 0; i < times; i += 1) list.push(entry);
        scripted.set(op, list);
    };

    const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            const url = new URL(req.url ?? '/', 'http://fake');
            const method = req.method ?? '';
            let json: unknown;
            try {
                json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
                json = undefined;
            }
            requests.push({
                method,
                path: url.pathname,
                query: Object.fromEntries(url.searchParams),
                headers: req.headers,
                json,
            });
            const send = (status: number, body: unknown) => {
                res.writeHead(status, JSON_HEADERS);
                res.end(JSON.stringify(body));
            };
            if (req.headers.authorization !== 'Bearer test-token') return send(401, { message: 'Bad credentials' });
            const op = opOf(method, url.pathname);
            if (op === null) return send(404, { message: 'Not Found' });
            const script = scripted.get(op)?.shift();
            if (script === 'drop') return void req.socket.destroy();
            if (script) {
                res.writeHead(script.status, script.headers ?? JSON_HEADERS);
                if (script.hang) res.write(script.body ?? '');
                else res.end(script.body);
                return;
            }
            const parts = url.pathname.split('/');
            const repo = `${parts[2]}/${parts[3]}`;
            if (op === 'list') {
                const page = Number(url.searchParams.get('page') ?? '1');
                const size = Number(url.searchParams.get('per_page') ?? DEFAULT_PAGE_SIZE);
                const all = threadOf(repo, Number(parts[5]));
                return send(200, all.slice((page - 1) * size, page * size));
            }
            if (op === 'create') {
                const body = (json as { body?: string } | undefined)?.body ?? '';
                return send(HTTP_CREATED, store(repo, Number(parts[5]), body));
            }
            const found = byId.get(Number(parts[6]));
            if (!found) return send(404, { message: 'Not Found' });
            if (op === 'update') found.body = (json as { body?: string } | undefined)?.body ?? '';
            return send(200, found);
        });
    });
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
        url: base,
        requests,
        comments: (repo, number) => [...threadOf(repo, number)],
        seed: (repo, number, comment) => store(repo, number, comment.body, comment.userType),
        failNext: (op, reply, times = 1) => queue(op, reply, times),
        dropNext: (op) => queue(op, 'drop', 1),
        hangNext: (op) => queue(op, { status: 200, headers: JSON_HEADERS, body: '[', hang: true }, 1),
        close: () =>
            new Promise<void>((resolve) => {
                for (const socket of sockets) socket.destroy();
                server.close(() => resolve());
            }),
    };
}
