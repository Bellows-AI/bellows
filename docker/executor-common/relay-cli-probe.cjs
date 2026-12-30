#!/usr/bin/env node
'use strict';
/**
 * Image check, never baked into an image (the checks mount it): the real agent CLI of an image reaches the model relay with
 * the configuration the driver writes, and the relay's key is filled in from the environment. The relay is this repository's
 * `model-relay.cjs` on its real port in front of a stub that stands for the gateway and records what reaches it; no
 * credential and no model is involved, so the stub answers every call with an error and the first request is enough.
 *
 *   node relay-cli-probe.cjs claude|opencode
 *
 * Prints one line: `tools=<n> model=<n>`, the calls that reached the gateway on `/bellows/` and on `/openai/gw/` with the
 * gateway token, and that carried no relay key. The configuration is a copy of `driver/src/master-prompt.ts` and
 * `driver/src/runner-plan/runner-plan.ts`, which `driver/test/master-prompt.test.ts` and `runner-plan.test.ts` pin.
 */
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const KIND = process.argv[2];
const RELAY_MODULE = process.env.RELAY_MODULE || '/usr/local/bin/model-relay.cjs';
const KEY = 'probe-key-0123456789abcdef';
const TOKEN = 'gwt_probe';
const KEY_HEADER = 'x-bellows-relay-key';
/** The relay's port; a run outside an image, where another relay may hold it, names another. */
const PORT = Number(process.env.RELAY_PORT) || 18788;
const BELLOWS_URL = `http://127.0.0.1:${PORT}/bellows/mcp`;
const CLI_DEADLINE_MS = 60_000;

const seen = [];
const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
        seen.push({ url: req.url ?? '', token: req.headers['x-factory-gateway-token'], key: req.headers[KEY_HEADER] });
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":"probe"}');
    });
});

function cliCall(upstreamPort) {
    const env = { ...process.env, BELLOWS_RELAY_KEY: KEY };
    if (KIND === 'claude') {
        const mcp = { mcpServers: { bellows: { type: 'http', url: BELLOWS_URL, headers: { [KEY_HEADER]: '${BELLOWS_RELAY_KEY}' } } } };
        return spawn(process.env.CLI || 'claude', ['-p', 'hi', '--mcp-config', JSON.stringify(mcp), '--strict-mcp-config'], {
            env: { ...env, ANTHROPIC_API_KEY: 'sk-probe', ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}/anthropic` },
            timeout: CLI_DEADLINE_MS,
            stdio: 'ignore',
        });
    }
    const config = {
        provider: {
            gw: {
                npm: '@ai-sdk/openai-compatible',
                options: {
                    apiKey: 'gateway',
                    baseURL: `http://127.0.0.1:${PORT}/openai/gw`,
                    headers: { [KEY_HEADER]: '{env:BELLOWS_RELAY_KEY}' },
                },
                models: { m: {} },
            },
        },
        model: 'gw/m',
        mcp: { bellows: { type: 'remote', url: BELLOWS_URL, enabled: true, headers: { [KEY_HEADER]: '{env:BELLOWS_RELAY_KEY}' } } },
    };
    return spawn(process.env.CLI || 'opencode', ['run', 'hi'], {
        env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
        timeout: CLI_DEADLINE_MS,
        stdio: 'ignore',
    });
}

upstream.listen(0, '127.0.0.1', () => {
    const upstreamPort = upstream.address().port;
    const { createRelay } = require(path.resolve(RELAY_MODULE));
    const relay = createRelay(async () => ({ url: `http://127.0.0.1:${upstreamPort}`, token: TOKEN }), undefined, KEY);
    relay.listen(PORT, '127.0.0.1', () => {
        // Asynchronous: this process keeps answering for the relay and the stub while the CLI runs.
        const child = cliCall(upstreamPort);
        child.on('exit', () => {
            const reached = (prefix) =>
                seen.filter((call) => call.url.startsWith(prefix) && call.token === TOKEN && call.key === undefined).length;
            console.log(`tools=${reached('/bellows/')} model=${reached('/openai/gw/')}`);
            process.exit(0);
        });
    });
});
