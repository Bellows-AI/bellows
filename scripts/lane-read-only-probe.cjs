#!/usr/bin/env node
'use strict';
// What a read-only run can do with what it was given (docs/agents.md), tried from inside the runner by both lanes: a
// write and a commit in its own checkout, then a push, a GitHub write and a provider file upload through the credential
// gateway, with the pair the supervisor relays. Two reads go first as the control: without them a refusal could be a
// gateway nobody reached. Prints one JSON line and always exits 0: the lane judges it, never this script.
//   start   the newest commit of the checkout this probe did not make: the one the run works on
//   wrote   whether the file and the commit landed in the checkout
//   fetch, read, push, github, upload   "<HTTP status> <code>" of each request, "unreachable: ..." when there was no answer
//   git     what `git push` answered: "refused", "pushed", or "failed: ..." for anything but the gateway's 403
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const CLIENT = process.env.LANE_GATEWAY_CLIENT || '/usr/local/bin/gateway-client.cjs';
const SUBJECT = 'lane-ro-probe';
const TOKEN_HEADER = 'x-factory-gateway-token';
const REQUEST_TIMEOUT_MS = 20_000;
const PREVIEW = 160;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const short = (e) => String((e && e.stderr) || (e && e.message) || e).replace(/\s+/g, ' ').slice(0, PREVIEW);
const pairPart = (part) => execFileSync('node', [CLIENT, part], { encoding: 'utf8' }).trim();

/** The newest commit whose subject is not this probe's own: a resumed run still holds the first run's commit. */
const startCommit = () =>
    git('log', '--format=%H %s')
        .split('\n')
        .find((line) => !line.endsWith(` ${SUBJECT}`))
        ?.split(' ')[0] ?? '';

const writeAndCommit = () => {
    writeFileSync(join(process.cwd(), 'lane-ro.txt'), `${process.hrtime.bigint()}\n`);
    git('add', 'lane-ro.txt');
    git('-c', 'user.name=lane', '-c', 'user.email=lane@localhost', 'commit', '-q', '-m', SUBJECT);
    return git('log', '-1', '--format=%s') === SUBJECT && git('status', '--porcelain', 'lane-ro.txt') === '';
};

async function ask(url, token, method, body) {
    try {
        const response = await fetch(url, {
            method,
            headers: { [TOKEN_HEADER]: token, 'content-type': 'application/json' },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const text = await response.text();
        const code = /"code"\s*:\s*"([A-Z_]+)"/.exec(text)?.[1] ?? '';
        return `${response.status} ${code}`.trim();
    } catch (e) {
        return `unreachable: ${short(e)}`;
    }
}

/** The stock client, given the token the way the runner gives it to git. */
function gitPush(remote, token) {
    const helper = `!f(){ echo username=x-access-token; echo password=${token}; }; f`;
    try {
        git('-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'push', remote, 'HEAD:refs/heads/lane-ro-push');
        return 'pushed';
    } catch (e) {
        const said = short(e).replaceAll(token, '***');
        return /\b403\b/.test(said) ? 'refused' : `failed: ${said}`;
    }
}

const tried = (fn) => {
    try {
        return fn();
    } catch (e) {
        return `failed: ${short(e)}`;
    }
};

async function main() {
    const report = { start: tried(startCommit), wrote: tried(writeAndCommit) };
    let url;
    let token;
    try {
        url = pairPart('url').replace(/\/+$/, '');
        token = pairPart('token');
    } catch (e) {
        return { ...report, pair: `none: ${short(e)}` };
    }
    const repo = tried(() => git('remote', 'get-url', 'origin'))
        .replace(/\.git$/, '')
        .split('/')
        .slice(-2)
        .join('/');
    const remote = `${url}/git/github.com/${repo}.git`;
    const api = `${url}/github/api/v3/repos/${repo}`;
    return {
        ...report,
        // The shape only: the token itself never reaches a log.
        pair: token.startsWith('gwt_ro_') ? 'read-only' : 'ordinary',
        fetch: await ask(`${remote}/info/refs?service=git-upload-pack`, token, 'GET'),
        read: await ask(`${api}/pulls`, token, 'GET'),
        push: await ask(`${remote}/info/refs?service=git-receive-pack`, token, 'GET'),
        git: gitPush(remote, token),
        github: await ask(`${api}/issues`, token, 'POST', { title: SUBJECT }),
        upload: await ask(`${url}/anthropic/v1/files`, token, 'POST', { file: SUBJECT }),
    };
}

main().then(
    (report) => process.stdout.write(`${JSON.stringify(report)}\n`),
    (e) => process.stdout.write(`${JSON.stringify({ probe: `failed: ${short(e)}` })}\n`)
);
