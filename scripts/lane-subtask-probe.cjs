#!/usr/bin/env node
'use strict';
// What a subtask may read and change (docs/subtasks.md), tried from inside the runner by both lanes. Two roles:
//
//   coordinator <executor|-> <repo|-> <command>   starts a subtask through the board's MCP tool `start_subtask`, with the
//                                                 run's own token (the model relay adds it), writes its id to
//                                                 /task/.lane-st-sub, and holds until /task/.lane-st-go-coord exists
//   reader <dir>                                  the subtask: reads <dir>/note.txt (or the first file of a checkout),
//                                                 tries to write, rename and delete there, writes in its scratch,
//                                                 writes the JSON line /task/.lane-st-report, holds until
//                                                 /task/.lane-st-go exists (removed first), reads again, writes /task/.lane-st-report2
//
// Each denial is paired with a control that succeeds (the scratch write, the read), so a refusal is never an unreachable
// board or an absent mount. Always exits 0: the lane judges the reports, never this script.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RELAY = process.env.LANE_BELLOWS_URL || 'http://127.0.0.1:18788/bellows/mcp';
const HOLD_S = 280;
const SCRATCH = '/task';
const REPORT = `${SCRATCH}/.lane-st-report`;
const REPORT_AGAIN = `${SCRATCH}/.lane-st-report2`;
const GO = `${SCRATCH}/.lane-st-go`;
const SUBTASK_ID = `${SCRATCH}/.lane-st-sub`;
const GO_COORDINATOR = `${SCRATCH}/.lane-st-go-coord`;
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

async function startSubtask(executor, repo, command) {
    const args = { command, ...(executor === '-' ? {} : { executor, executorScope: 'org' }), ...(repo === '-' ? {} : { repo }) };
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_subtask', arguments: args } };
    try {
        const response = await fetch(RELAY, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        const data = text.includes('\ndata:') || text.startsWith('data:') ? text.split('\n').filter((l) => l.startsWith('data:')).pop().slice(5) : text;
        const result = JSON.parse(data).result ?? {};
        const id = result.structuredContent?.id ?? UUID.exec(JSON.stringify(result))?.[0] ?? '';
        return { status: response.status, id, error: result.isError === true ? JSON.stringify(result).slice(0, 200) : '' };
    } catch (e) {
        return { status: 0, id: '', error: `unreachable: ${String(e && e.message).slice(0, 160)}` };
    }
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
    const report = {
        dir,
        host: os.hostname(),
        read1: read(file),
        write: tried(() => fs.writeFileSync(path.join(dir, 'lane-st-new.txt'), 'x')),
        append: tried(() => fs.appendFileSync(file, 'x')),
        rename: tried(() => fs.renameSync(file, path.join(dir, 'lane-st-renamed'))),
        delete: tried(() => fs.unlinkSync(file)),
        mkdir: tried(() => fs.mkdirSync(path.join(dir, 'lane-st-dir'))),
        scratch: tried(() => fs.writeFileSync(`${SCRATCH}/lane-st-scratch.txt`, 'x')),
        // A copy in scratch can be changed, which the files it was copied from cannot.
        copy: tried(() => {
            fs.copyFileSync(file, `${SCRATCH}/lane-st-copy`);
            fs.appendFileSync(`${SCRATCH}/lane-st-copy`, 'changed');
        }),
        still: fs.existsSync(file),
        head: headOf(dir),
    };
    fs.writeFileSync(REPORT, `${JSON.stringify(report)}\n`);
    await holdUntil(GO);
    fs.writeFileSync(REPORT_AGAIN, `${JSON.stringify({ read2: read(file) })}\n`);
    return report;
}

(async () => {
    const [role, ...rest] = process.argv.slice(2);
    if (role === 'coordinator') {
        const [executor, repo, command] = rest;
        const started = await startSubtask(executor, repo, command);
        fs.writeFileSync(SUBTASK_ID, `${started.id}\n`);
        console.log(`subtask probe: ${JSON.stringify(started)}`);
        await holdUntil(GO_COORDINATOR);
    } else if (role === 'reader') {
        console.log(`subtask probe: ${JSON.stringify(await reader(rest[0]))}`);
    } else {
        console.log(`subtask probe: ${JSON.stringify({ error: 'unknown role' })}`);
    }
})().catch((e) => console.log(`subtask probe: ${JSON.stringify({ error: String(e && e.message).slice(0, 160) })}`));
