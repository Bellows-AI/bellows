#!/usr/bin/env node
'use strict';
/**
 * The model relay (docs/gateway-model.md): the loopback endpoint an OpenCode config names for every provider whose key the
 * platform holds (`http://127.0.0.1:18788/openai/<provider id>`). It forwards each call to the credential gateway
 * with the attempt's gateway token and holds no key. A takeover gives the attempt a new token, so the pair is asked
 * of the supervisor on every request (`gateway-client.cjs`) and never kept. Only `/openai/...` and `/bellows/...` (the
 * board's MCP for a repository-free task) are served; the gateway chooses the credential from the path, and the
 * client's own credential headers never cross.
 *
 * One file, built into the OpenCode image beside `gateway-client.cjs`.
 */
const http = require('node:http');
const https = require('node:https');
const { currentGateway } = require('./gateway-client.cjs');

/** `MODEL_RELAY_PORT` of core/src/gateway-model-route.ts; driver/test/model-relay.test.ts pins the two together. */
const PORT = 18788;
const HOST = '127.0.0.1';
const PREFIXES = ['/openai/', '/bellows/'];
const TOKEN_HEADER = 'x-factory-gateway-token';
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const HTTP_BAD_REQUEST = 400;
const RETRY_SECONDS = '1';
/** How long the gateway may take to start answering; a stream that has started is never cut by it. */
const HEADERS_TIMEOUT_MS = 120_000;
/** Request headers that never cross: the connection's own and every credential a client could present. */
const REQUEST_DROPPED = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'host', 'content-length', 'authorization', 'x-api-key', 'cookie', TOKEN_HEADER,
]);
const RESPONSE_DROPPED = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'trailer', 'te']);

/** An error in the OpenAI shape, so the CLI shows the sentence; a stream already started is cut instead. */
function fail(res, status, type, message, headers = {}) {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    const body = JSON.stringify({ error: { message, type } });
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers });
    res.end(body);
}

const unavailable = (res) =>
    fail(res, HTTP_UNAVAILABLE, 'gateway_unavailable', 'The gateway cannot be reached now.', { 'retry-after': RETRY_SECONDS });

/** True when any segment of the path, percent-decoded, is `..`: the URL parser would fold it into another route. */
function climbs(url) {
    const path = url.split(/[?#]/, 1)[0];
    let decoded;
    try {
        decoded = decodeURIComponent(path);
    } catch {
        return true;
    }
    return decoded.split(/[\\/]/).includes('..');
}

function filtered(headers, dropped) {
    const out = {};
    for (const [name, value] of Object.entries(headers)) if (!dropped.has(name)) out[name] = value;
    return out;
}

/** The request handler over a pair source (`currentGateway` in the image, a stub in the tests). */
function relayHandler(getGateway, headersTimeoutMs) {
    return async (req, res) => {
        if (!PREFIXES.some((prefix) => (req.url ?? '').startsWith(prefix))) {
            fail(res, HTTP_NOT_FOUND, 'not_found', 'This model route does not exist.');
            return;
        }
        if (climbs(req.url)) {
            fail(res, HTTP_BAD_REQUEST, 'invalid_request', 'This model route is not valid.');
            return;
        }
        // Registered before the first await: a client that leaves while the pair is being read must stop the call.
        let gone = false;
        let upstream = null;
        let timer = null;
        res.on('close', () => {
            clearTimeout(timer);
            if (res.writableFinished) return;
            gone = true;
            upstream?.destroy();
        });
        let pair = null;
        try {
            pair = await getGateway(process.env);
        } catch {
            pair = null;
        }
        if (gone) return;
        if (pair === null) {
            unavailable(res);
            return;
        }
        let target;
        try {
            target = new URL(pair.url.replace(/\/+$/, '') + req.url);
        } catch {
            unavailable(res);
            return;
        }
        const headers = { ...filtered(req.headers, REQUEST_DROPPED), [TOKEN_HEADER]: pair.token };
        const client = target.protocol === 'https:' ? https : http;
        upstream = client.request(target, { method: req.method, headers }, (answer) => {
            clearTimeout(timer);
            res.writeHead(answer.statusCode ?? HTTP_BAD_GATEWAY, filtered(answer.headers, RESPONSE_DROPPED));
            answer.on('error', () => res.destroy());
            answer.pipe(res);
        });
        upstream.on('error', () =>
            fail(res, HTTP_BAD_GATEWAY, 'gateway_unreachable', 'The gateway did not answer.', { 'retry-after': RETRY_SECONDS })
        );
        timer = setTimeout(() => upstream.destroy(), headersTimeoutMs);
        req.pipe(upstream);
    };
}

const createRelay = (getGateway = currentGateway, headersTimeoutMs = HEADERS_TIMEOUT_MS) =>
    http.createServer(relayHandler(getGateway, headersTimeoutMs));

if (require.main === module) {
    const server = createRelay();
    server.on('error', (error) => {
        process.stderr.write(`model-relay: cannot listen on ${HOST}:${PORT}: ${error.code ?? error.message}\n`);
        process.exit(1);
    });
    process.on('SIGTERM', () => process.exit(0));
    server.listen(PORT, HOST);
}

module.exports = { createRelay, PORT };
