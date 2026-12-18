#!/usr/bin/env node
'use strict';
/*
 * Git over HTTPS through the credential gateway (docs/gateway-github.md). No GitHub token is in this container: git's
 * `https://github.com/` is rewritten to the gateway's git route and the credential git sends there is the attempt's
 * gateway token, read from the supervisor's relay (`gateway-client.cjs`) on every ask, so a takeover's new token is
 * followed. The token goes to stdout for git and nowhere else; stderr carries guidance only.
 *
 *   node git-gateway-credential.cjs configure   write the global git config (the entrypoint runs it once)
 *   node git-gateway-credential.cjs git get     git's credential protocol: the answer on stdout
 *   node git-gateway-credential.cjs git store|erase   nothing to do
 *
 * One file, built into both executor images (driver/test/executor-images.test.ts).
 */
const { execFileSync } = require('node:child_process');
const { currentGateway } = require('./gateway-client.cjs');

const CONFIGURE_WAIT_MS = 15_000;
const RETRY_MS = 250;
const GUIDANCE = 'git-gateway-credential: the credential gateway did not answer; git runs without a credential.\n';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** git's request on stdin: `key=value` lines up to a blank one. */
const fieldsOf = (input) =>
    Object.fromEntries(
        input
            .split('\n')
            .filter((line) => line.includes('='))
            .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    );

const readStdin = () =>
    new Promise((resolve) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => {
            data += chunk;
        });
        process.stdin.on('end', () => resolve(data));
        process.stdin.on('error', () => resolve(data));
        process.stdin.on('close', () => resolve(data));
    });

/** The settings that send github.com to the gateway: the rewrite, and the helper scoped to the gateway's origin. */
const settingsOf = (pair, script) => [
    [`url.${pair.url.replace(/\/+$/, '')}/git/github.com/.insteadOf`, 'https://github.com/'],
    [`credential.${new URL(pair.url).origin}.helper`, `!node '${script}' git`],
];

/**
 * Waits for the supervisor's answer, then writes the two settings; 1 (nothing written) when none came by the
 * deadline. Each ask is bounded by the time left, so the whole wait never outlasts `wait` ms; an answer that
 * arrives after the deadline is not used.
 */
async function configure(env, { wait = CONFIGURE_WAIT_MS, script = __filename } = {}) {
    const deadline = Date.now() + wait;
    for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) return 1;
        const pair = await currentGateway(env, { deadlineMs: left });
        if (pair && Date.now() <= deadline) {
            for (const [key, value] of settingsOf(pair, script)) {
                execFileSync('git', ['config', '--global', '--replace-all', key, value], { stdio: 'ignore', env });
            }
            return 0;
        }
        await sleep(Math.max(0, Math.min(RETRY_MS, deadline - Date.now())));
    }
}

/** git's `get` for the gateway origin: the gateway token. Any other host is not ours to answer. */
async function answer(env, input, stdout, stderr) {
    const fields = fieldsOf(input);
    const pair = await currentGateway(env);
    if (!pair) {
        stderr(GUIDANCE);
        return 1;
    }
    const origin = new URL(pair.url);
    if (`${fields.protocol}:` !== origin.protocol || fields.host !== origin.host) return 0;
    stdout(`username=x-access-token\npassword=${pair.token}\n`);
    return 0;
}

async function main(argv, deps) {
    const [mode, operation] = argv;
    if (mode === 'configure') {
        const code = await configure(deps.env);
        if (code !== 0) deps.stderr(GUIDANCE);
        return code;
    }
    if (mode === 'git') {
        const input = await deps.stdin();
        if (operation !== 'get') return 0;
        return answer(deps.env, input, deps.stdout, deps.stderr);
    }
    deps.stderr('usage: git-gateway-credential.cjs configure | git <get|store|erase>\n');
    return 2;
}

if (require.main === module) {
    main(process.argv.slice(2), {
        env: process.env,
        stdin: readStdin,
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
    }).then(
        (code) => {
            process.exitCode = code;
        },
        () => {
            process.stderr.write('git-gateway-credential: failed unexpectedly; git runs without a credential.\n');
            process.exitCode = 1;
        }
    );
}

module.exports = { main, configure, CONFIGURE_WAIT_MS };
