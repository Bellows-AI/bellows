#!/usr/bin/env node
'use strict';
// The kind lane's stand-in for OpenCode's provider call: one streaming Messages request to the `anthropic`
// provider block's baseURL (the model relay in the pod), retried the way a lost gateway looks from there:
// a refused or reset connection, a 502, a 503 or a stream that ends before message_stop. Any other status fails.
const http = require('node:http');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One call: { status, complete }; status 0 is a connection that failed or was cut, complete is a stream that reached message_stop. */
const once = (url, key, timeoutMs) =>
    new Promise((resolve) => {
        const body = JSON.stringify({
            model: 'fake-model',
            max_tokens: 16,
            stream: true,
            messages: [{ role: 'user', content: 'hello' }],
        });
        let status = 0;
        let text = '';
        const request = http.request(
            url,
            {
                method: 'POST',
                timeout: timeoutMs,
                headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(body),
                    'x-api-key': key,
                    'anthropic-version': '2023-06-01',
                    ...(process.env.BELLOWS_RELAY_KEY ? { 'x-bellows-relay-key': process.env.BELLOWS_RELAY_KEY } : {}),
                },
            },
            (response) => {
                status = response.statusCode ?? 0;
                response.setEncoding('utf8');
                response.on('data', (chunk) => {
                    text += chunk;
                });
                response.on('close', () => resolve({ status, complete: text.includes('message_stop') }));
            }
        );
        request.on('timeout', () => request.destroy());
        request.on('error', () => resolve({ status: 0, complete: false }));
        request.end(body);
    });

const callModel = async (env, { deadlineMs = 120000, retryMs = 1000, print = console.log } = {}) => {
    let options;
    try {
        options = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}').provider?.anthropic?.options;
    } catch {
        options = undefined;
    }
    if (!options?.baseURL || !options?.apiKey) {
        print('model-call failed: no provider block');
        return 1;
    }
    const url = `${options.baseURL}/messages`;
    const until = Date.now() + deadlineMs;
    for (let attempts = 1; ; attempts += 1) {
        const { status, complete } = await once(url, options.apiKey, Math.max(1000, until - Date.now()));
        const success = status >= 200 && status < 300;
        if (success && complete) {
            print(`model-call ok attempts=${attempts}`);
            return 0;
        }
        if (!(status === 0 || status === 502 || status === 503 || success)) {
            print(`model-call failed status=${status}`);
            return 1;
        }
        if (Date.now() >= until) {
            print(`model-call failed: no answer in ${deadlineMs} ms`);
            return 1;
        }
        await sleep(retryMs);
    }
};

module.exports = { callModel };

if (require.main === module) {
    callModel(process.env).then((code) => process.exit(code));
}
