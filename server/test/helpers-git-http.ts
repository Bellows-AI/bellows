import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface GitBackend {
    /** `http://127.0.0.1:<port>`: the base URL of `<root>/<owner>/<repo>.git` repositories. */
    url: string;
    /** `<method> <path>` of every request that passed the credential check. */
    requests: string[];
    close(): Promise<void>;
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_OK = 200;
const STATUS_RADIX = 10;
const HEADER_END_BYTES = 4;

/** Serves the bare repositories under `root` with `git http-backend`; any request without `expectedAuthorization` is a 401. */
export async function startGitBackend(root: string, expectedAuthorization: string): Promise<GitBackend> {
    const requests: string[] = [];
    const server = createServer((request, response) => {
        if (request.headers.authorization !== expectedAuthorization) {
            response.writeHead(HTTP_UNAUTHORIZED, { 'www-authenticate': 'Basic realm="upstream"' }).end('unauthorized');
            return;
        }
        const url = new URL(request.url ?? '/', 'http://upstream');
        requests.push(`${request.method} ${url.pathname}`);
        const cgi = spawn('git', ['http-backend'], {
            env: {
                PATH: process.env.PATH ?? '',
                GIT_PROJECT_ROOT: root,
                GIT_HTTP_EXPORT_ALL: '1',
                GIT_HTTP_RECEIVE_PACK_ENABLED: '1',
                REQUEST_METHOD: request.method ?? 'GET',
                PATH_INFO: url.pathname,
                QUERY_STRING: url.search.slice(1),
                CONTENT_TYPE: request.headers['content-type'] ?? '',
                CONTENT_LENGTH: request.headers['content-length'] ?? '',
                REMOTE_USER: 'x-access-token',
                REMOTE_ADDR: '127.0.0.1',
            },
            stdio: ['pipe', 'pipe', 'ignore'],
        });
        request.pipe(cgi.stdin);
        cgi.stdin.on('error', () => {});
        let head = Buffer.alloc(0);
        let sent = false;
        cgi.stdout.on('data', (chunk: Buffer) => {
            if (sent) {
                response.write(chunk);
                return;
            }
            head = Buffer.concat([head, chunk]);
            const end = head.indexOf('\r\n\r\n');
            if (end < 0) return;
            let status = HTTP_OK;
            const headers: Record<string, string> = {};
            for (const line of head.subarray(0, end).toString().split('\r\n')) {
                const colon = line.indexOf(':');
                const name = line.slice(0, colon).toLowerCase();
                const value = line.slice(colon + 1).trim();
                if (name === 'status') status = Number.parseInt(value, STATUS_RADIX);
                else headers[name] = value;
            }
            response.writeHead(status, headers);
            response.write(head.subarray(end + HEADER_END_BYTES));
            sent = true;
        });
        cgi.stdout.on('end', () => response.end());
        response.on('close', () => cgi.kill());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}
