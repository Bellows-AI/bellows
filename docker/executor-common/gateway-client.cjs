#!/usr/bin/env node
'use strict';
/**
 * The gateway pair a runner presents to the credential gateway: its URL and the attempt's token. A takeover gives
 * the attempt a new token, so the pair is asked of the supervisor on every call (`GET /gateway` of the agent's
 * control socket, `answerGateway` of driver/src/scripts/supervisor.cjs) and never taken from the environment, but for the pair a review step names for itself (below).
 *
 * Only a 200 carrying a well-formed pair counts; anything else — 404, an error, a hang-up, a cut-off or oversize
 * body, a missing socket, the deadline — is no answer. This never decides that an attempt has no gateway: the
 * caller treats no answer as "cannot reach the gateway now".
 *
 * As a command: `node gateway-client.cjs token` prints the token, `url` prints the URL, each with a newline and
 * nothing else on stdout; no answer, or any other argument, exits 1 with empty stdout. The token rides neither
 * argv nor stderr.
 *
 * One file, built into both executor images (driver/test/executor-images.test.ts).
 */
const http = require('node:http');

/** The agent's control socket (`control-proxy.cjs`); FACTORY_CONTROL_SOCKET replaces it for the tests' scratch socket. */
const SOCKET = '/run/factory-control/control.sock';
const DEADLINE_MS = 2000;
const BODY_LIMIT_BYTES = 1024;
const HTTP_OK = 200;
/** `BINDING_TOKEN` of driver/src/supervisor/supervisor-plan.ts. */
const TOKEN = /^\S{1,256}$/;

function parsedPair(text) {
    try {
        const { url, token } = JSON.parse(text);
        if (typeof token !== 'string' || !TOKEN.test(token)) return null;
        if (typeof url !== 'string' || !['http:', 'https:'].includes(new URL(url).protocol)) return null;
        return { url, token };
    } catch {
        return null;
    }
}

/** The relayed pair, or null for anything but a 200 with a well-formed pair. */
function relayedGateway(socketPath, deadlineMs) {
    return new Promise((resolve) => {
        let request;
        const settle = (pair) => {
            request?.destroy();
            resolve(pair);
        };
        try {
            request = http.request({
                socketPath,
                path: '/gateway',
                method: 'GET',
                signal: AbortSignal.timeout(deadlineMs),
            });
        } catch {
            return resolve(null);
        }
        request.on('error', () => settle(null));
        request.on('response', (response) => {
            if (response.statusCode !== HTTP_OK) return settle(null);
            const chunks = [];
            let size = 0;
            response.on('data', (chunk) => {
                size += chunk.length;
                if (size > BODY_LIMIT_BYTES) return settle(null);
                chunks.push(chunk);
            });
            response.on('error', () => settle(null));
            response.on('close', () => {
                if (!response.complete) return settle(null);
                settle(parsedPair(Buffer.concat(chunks).toString('utf8')));
            });
        });
        request.end();
    });
}

/** The names the driver gives a review step's own pair under (`REVIEW_GATEWAY_URL_ENV`, `REVIEW_GATEWAY_TOKEN_ENV` of the driver's claim module). */
const REVIEW_URL_ENV = 'FACTORY_REVIEW_GATEWAY_URL';
const REVIEW_TOKEN_ENV = 'FACTORY_REVIEW_GATEWAY_TOKEN';

/**
 * A review step has no control socket and its token is fixed for the step: a re-leased review is a new step with a new
 * token. Only both names, both well formed, count.
 */
const reviewGateway = (env) => parsedPair(JSON.stringify({ url: env[REVIEW_URL_ENV], token: env[REVIEW_TOKEN_ENV] }));

/** The pair to present now, or null. Read on every call, never cached. */
const currentGateway = (env, options = {}) => {
    const review = reviewGateway(env);
    if (review !== null) return Promise.resolve(review);
    return relayedGateway(options.socket ?? env.FACTORY_CONTROL_SOCKET ?? SOCKET, options.deadlineMs ?? DEADLINE_MS);
};

if (require.main === module) {
    const field = process.argv[2];
    currentGateway(process.env).then(
        (pair) => {
            if (pair === null || (field !== 'token' && field !== 'url')) {
                process.exitCode = 1;
                return;
            }
            process.stdout.write(`${pair[field]}\n`);
        },
        () => {
            process.exitCode = 1;
        }
    );
}

module.exports = { currentGateway, DEADLINE_MS, SOCKET };
