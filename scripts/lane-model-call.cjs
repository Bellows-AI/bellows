#!/usr/bin/env node
'use strict';
// One streamed model call through the credential gateway, the way a runner makes it: the pair comes from
// gateway-client.cjs, the request carries the attempt token, and a failed connection or a 5xx is retried (the kind
// lane's stand-in for Claude Code's own retry). Prints `model-call ok attempts=<n>` and exits 0, or `model-call failed`
// and exits 1 after the last try.
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const https = require('node:https');

const CLIENT = '/usr/local/bin/gateway-client.cjs';
const MAX_TRIES = 10;
const RETRY_MS = 1000;
const SERVER_ERROR = 500;
const BODY = JSON.stringify({
    model: 'fake-model',
    max_tokens: 16,
    stream: true,
    messages: [{ role: 'user', content: 'hello' }],
});

const pairPart = (part) => execFileSync('node', [CLIENT, part], { encoding: 'utf8' }).trim();

/** Resolves true when the whole stream was read from a non-5xx answer, false on a connection error or a 5xx. */
const attempt = (url, token) =>
    new Promise((resolve) => {
        const target = new URL('/anthropic/v1/messages', url);
        const client = target.protocol === 'https:' ? https : http;
        const request = client.request(
            target,
            { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': token } },
            (response) => {
                response.resume();
                response.on('end', () => resolve(response.statusCode < SERVER_ERROR && response.complete));
                response.on('error', () => resolve(false));
            }
        );
        request.on('error', () => resolve(false));
        request.end(BODY);
    });

async function main() {
    for (let tries = 1; tries <= MAX_TRIES; tries++) {
        // The pair is asked again on every try: a takeover gives the attempt a new token.
        let ok = false;
        try {
            ok = await attempt(pairPart('url'), pairPart('token'));
        } catch {
            ok = false;
        }
        if (ok) {
            process.stdout.write(`model-call ok attempts=${tries}\n`);
            return 0;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
    process.stdout.write('model-call failed\n');
    return 1;
}

main().then((code) => process.exit(code));
