#!/usr/bin/env node
'use strict';
// What a subtask may read and change (docs/subtasks.md), tried from inside the runner by both lanes. Two roles:
//
//   coordinator <executor|-> <repo|-> <command>   starts a subtask through the board's MCP tool `start_subtask`, with the
//                                                 run's own token (the model relay adds it), writes its id to
//                                                 /task/.lane-st-sub, and holds until /task/.lane-st-go-coord exists
//   coordinator-two <executor|-> <executor|-> <command>
//                                                 the same with two subtasks, for a driver with one slot: writes
//                                                 /task/.lane-st-up, waits for /task/.lane-st-go-start, starts both and
//                                                 writes both ids, one per line, to /task/.lane-st-sub
//   reader <dir>                                  the subtask: reads <dir>/note.txt (or the first file of a checkout),
//                                                 tries to write, rename and delete there, writes in its scratch,
//                                                 writes the JSON line /task/.lane-st-report, holds until
//                                                 /task/.lane-st-go exists (removed first), reads again, writes /task/.lane-st-report2
//
// Each denial is paired with a control that succeeds (the scratch write, the read), so a refusal is never an unreachable
// board or an absent mount. Always exits 0: the lane judges the reports, never this script.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RELAY = process.env.LANE_BELLOWS_URL || 'http://127.0.0.1:18788/bellows/mcp';
// How long a run holds for the lane's release. It must outlast the whole check that holds it, the loss of a pod and its
// replacement included, or the subtask is stopped with its asker: the lanes set LANE_ST_HOLD_S (900 s), this default is for
// a probe run by hand.
const HOLD_S = Number(process.env.LANE_ST_HOLD_S) || 280;
const CALL_DEADLINE_MS = 120_000;
const RETRY_MS = 1000;
const SCRATCH = process.env.LANE_ST_SCRATCH || '/task';
const REPORT = `${SCRATCH}/.lane-st-report`;
const REPORT_AGAIN = `${SCRATCH}/.lane-st-report2`;
const GO = `${SCRATCH}/.lane-st-go`;
const SUBTASK_ID = `${SCRATCH}/.lane-st-sub`;
const GO_COORDINATOR = `${SCRATCH}/.lane-st-go-coord`;
const UP = `${SCRATCH}/.lane-st-up`;
const GO_START = `${SCRATCH}/.lane-st-go-start`;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const holdUntil = async (file) => {
    const end = Date.now() + HOLD_S * 1000;
    while (!fs.existsSync(file) && Date.now() < end) await sleep(1000);
};
/** "ok" when the operation worked, else the error code: a refusal is a code, never a silence. */
const tried = (operation) => {
    try {
        operation();
        return 'ok';
    } catch (e) {
        return String(e && e.code ? e.code : e).slice(0, 40);
    }
};

/** One call of the tool. `retry` is true for what a relay that is not up yet, or a board that is busy, looks like. */
async function callOnce(url, body) {
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                ...(process.env.BELLOWS_RELAY_KEY ? { 'x-bellows-relay-key': process.env.BELLOWS_RELAY_KEY } : {}),
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        if (response.status === 0 || response.status === 502 || response.status === 503) return { retry: true, status: response.status };
        const lines = text.split('\n').filter((l) => l.startsWith('data:'));
        const data = lines.length > 0 ? lines[lines.length - 1].slice(5) : text;
        const result = JSON.parse(data).result ?? {};
        const id = result.structuredContent?.id ?? UUID.exec(JSON.stringify(result))?.[0] ?? '';
        return { status: response.status, id, error: result.isError === true ? JSON.stringify(result).slice(0, 200) : '' };
    } catch (e) {
        return { retry: true, status: 0, error: `unreachable: ${String(e && e.message).slice(0, 160)}` };
    }
}

/**
 * Starts the subtask. The relay is a process the stub starts in the background, so the first calls may find nothing
 * listening: the call is repeated within a bound, always with one idempotency key, so a call whose answer was lost starts
 * one subtask and the repeat reads it.
 */
async function startSubtask(executor, repo, command, { url = RELAY, deadlineMs = CALL_DEADLINE_MS, retryMs = RETRY_MS } = {}) {
    const args = {
        command,
        idempotencyKey: `lane-st-${crypto.randomUUID()}`,
        ...(executor === '-' ? {} : { executor, executorScope: 'org' }),
        ...(repo === '-' ? {} : { repo }),
    };
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_subtask', arguments: args } };
    const until = Date.now() + deadlineMs;
    let last;
    for (;;) {
        last = await callOnce(url, body);
        if (!last.retry || Date.now() >= until) break;
        await sleep(retryMs);
    }
    return { status: last.status, id: last.id ?? '', error: last.error ?? '' };
}

/** The file to read in a directory: note.txt when it is there, else the first regular file that is not git's. */
function fileIn(dir) {
    if (fs.existsSync(path.join(dir, 'note.txt'))) return 'note.txt';
    return fs.readdirSync(dir).find((name) => name !== '.git' && fs.statSync(path.join(dir, name)).isFile()) ?? '';
}

/** The commit a checkout stands at, or "none" for a directory that is no checkout. */
const headOf = (dir) => {
    try {
        return execFileSync('git', ['-c', 'safe.directory=*', '-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return 'none';
    }
};

const read = (file) => {
    try {
        return fs.readFileSync(file, 'utf8').trim();
    } catch (e) {
        return `unreadable: ${e.code}`;
    }
};

async function reader(dir) {
    // Every run holds until a release of its own: a follow-up, or a pod that replaces a lost one, finds the last one's gone.
    for (const file of [GO, REPORT, REPORT_AGAIN]) fs.rmSync(file, { force: true });
    const name = fileIn(dir);
    const file = path.join(dir, name);
    // A directory with no file to try anything on proves nothing: every try says so, and none can pass for a refusal.
    const none = 'skipped: no file to read in the directory';
    const on = (operation) => (name === '' ? none : tried(operation));
    const report = {
        dir,
        host: os.hostname(),
        ...(name === '' ? { error: none } : {}),
        read1: name === '' ? none : read(file),
        write: tried(() => fs.writeFileSync(path.join(dir, 'lane-st-new.txt'), 'x')),
        append: on(() => fs.appendFileSync(file, 'x')),
        rename: on(() => fs.renameSync(file, path.join(dir, 'lane-st-renamed'))),
        delete: on(() => fs.unlinkSync(file)),
        mkdir: tried(() => fs.mkdirSync(path.join(dir, 'lane-st-dir'))),
        scratch: tried(() => fs.writeFileSync(`${SCRATCH}/lane-st-scratch.txt`, 'x')),
        // A copy in scratch can be changed, which the files it was copied from cannot.
        copy: on(() => {
            fs.copyFileSync(file, `${SCRATCH}/lane-st-copy`);
            fs.appendFileSync(`${SCRATCH}/lane-st-copy`, 'changed');
        }),
        still: name !== '' && fs.existsSync(file),
        head: headOf(dir),
    };
    fs.writeFileSync(REPORT, `${JSON.stringify(report)}\n`);
    await holdUntil(GO);
    fs.writeFileSync(REPORT_AGAIN, `${JSON.stringify({ read2: name === '' ? none : read(file) })}\n`);
    return report;
}

module.exports = { startSubtask };

if (require.main === module) {
    (async () => {
        const [role, ...rest] = process.argv.slice(2);
        if (role === 'coordinator') {
            const [executor, repo, command] = rest;
            const started = await startSubtask(executor, repo, command);
            fs.writeFileSync(SUBTASK_ID, `${started.id}\n`);
            console.log(`subtask probe: ${JSON.stringify(started)}`);
            await holdUntil(GO_COORDINATOR);
        } else if (role === 'coordinator-two') {
            const [first, second, command] = rest;
            fs.writeFileSync(UP, 'up\n');
            await holdUntil(GO_START);
            const one = await startSubtask(first, '-', command);
            const two = await startSubtask(second, '-', command);
            fs.writeFileSync(SUBTASK_ID, `${one.id}\n${two.id}\n`);
            console.log(`subtask probe: ${JSON.stringify([one, two])}`);
            await holdUntil(GO_COORDINATOR);
        } else if (role === 'reader') {
            console.log(`subtask probe: ${JSON.stringify(await reader(rest[0]))}`);
        } else {
            console.log(`subtask probe: ${JSON.stringify({ error: 'unknown role' })}`);
        }
    })().catch((e) => console.log(`subtask probe: ${JSON.stringify({ error: String(e && e.message).slice(0, 160) })}`));
}
