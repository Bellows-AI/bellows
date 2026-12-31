#!/usr/bin/env node
'use strict';
// What a subtask may read and change (docs/subtasks.md), tried from inside the runner by both lanes. Two roles:
//
//   coordinator <executor|-> <repo|-> <command> [flags]
//                                                 starts a subtask through the board's MCP tool `start_subtask`, with the
//                                                 run's own token (the model relay adds it), writes its id to
//                                                 /task/.lane-st-sub, and holds until /task/.lane-st-go-coord exists.
//                                                 It also writes /task/.lane-st-parent: its address, and what its own relay
//                                                 answers to a call without the key (the control of the subtask's check).
//                                                 Flags: `wait` waits for the subtask within this run (wait_task, again
//                                                 after a timeout) and reads its result into /task/.lane-st-result;
//                                                 `create` also asks for create_task and records the answer in
//                                                 /task/.lane-st-create
//                                                 `gated` writes {} to /task/.lane-st-parent and `up` to /task/.lane-st-up first and starts
//                                                 the subtask only once /task/.lane-st-go-start exists; `refusals=<task id>,<repo>` then
//                                                 calls get_task on that id and create_task in that repository and writes both answers,
//                                                 { sibling, create }, each { error, text }, to /task/.lane-st-refused
//   goal <lead repo> [<other repo>]               a coordinator with a goal, by what it finds in /task/.lane-goal: no file starts a task in
//                                                 each repository (one repository: one task) and one wait for all of them; a pending
//                                                 question of one of them is answered `Blue`; else every result is read. Prints
//                                                 `goal probe: {"act":"start|answer|read|error",…}`
//   coordinator-two <executor|-> <executor|-> <command>
//                                                 the same with two subtasks, for a driver with one slot: writes
//                                                 /task/.lane-st-up, waits for /task/.lane-st-go-start, starts both and
//                                                 writes both ids, one per line, to /task/.lane-st-sub
//   reader <dir>                                  the subtask: reads <dir>/note.txt (or the first file of a checkout),
//                                                 tries to write, rename and delete there, writes in its scratch,
//                                                 writes the JSON line /task/.lane-st-report, holds until
//                                                 /task/.lane-st-go exists (removed first), reads again, writes /task/.lane-st-report2.
//                                                 The report also says whether the parent's relay answers at the parent's
//                                                 address (read from /source/.lane-st-parent): it must not
//
// Each denial is paired with a control that succeeds (the scratch write, the read), so a refusal is never an unreachable
// board or an absent mount. Always exits 0: the lane judges the reports, never this script.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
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
const SOURCE = process.env.LANE_ST_SOURCE || '/source';
const PARENT = `${SCRATCH}/.lane-st-parent`;
const RESULT = `${SCRATCH}/.lane-st-result`;
const CREATED = `${SCRATCH}/.lane-st-create`;
const RELAY_PORT = Number(process.env.LANE_ST_RELAY_PORT) || 18788;
// A listener on the parent's address, which the subtask must reach: it shows that the way to the parent is open, so that a
// relay that cannot be reached there is the relay's own doing and not a network that goes nowhere.
const CONTROL_PORT = 18799;
const UP = `${SCRATCH}/.lane-st-up`;
const GO_START = `${SCRATCH}/.lane-st-go-start`;
const REFUSED = `${SCRATCH}/.lane-st-refused`;
const GOAL = `${SCRATCH}/.lane-goal`;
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
async function callOnce(url, body, { key = true } = {}) {
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                ...(key && process.env.BELLOWS_RELAY_KEY ? { 'x-bellows-relay-key': process.env.BELLOWS_RELAY_KEY } : {}),
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        // The relay's refusal (no or a wrong key) is its answer, not a relay that is not up yet.
        if (response.status === 403) return { status: 403, id: '', structured: {}, error: text.slice(0, 200) };
        if (response.status === 0 || response.status === 502 || response.status === 503) return { retry: true, status: response.status };
        const lines = text.split('\n').filter((l) => l.startsWith('data:'));
        const data = lines.length > 0 ? lines[lines.length - 1].slice(5) : text;
        const parsed = JSON.parse(data);
        const result = parsed.result ?? {};
        // What the board said, whichever way: the message of a JSON-RPC error, else the text parts of the result.
        const said =
            typeof parsed.error?.message === 'string'
                ? parsed.error.message
                : (Array.isArray(result.content) ? result.content : [])
                      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
                      .join(' ');
        const id = result.structuredContent?.id ?? UUID.exec(JSON.stringify(result))?.[0] ?? '';
        return {
            status: response.status,
            id,
            structured: result.structuredContent ?? {},
            error: result.isError === true ? JSON.stringify(result).slice(0, 200) : '',
            text: said,
            failed: result.isError === true || parsed.error !== undefined,
        };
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

/** One call of any tool, repeated within a bound for what a relay not up yet looks like; the tool's own answer is returned whole. */
async function callTool(name, args, { url = RELAY, deadlineMs = CALL_DEADLINE_MS, retryMs = RETRY_MS } = {}) {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const until = Date.now() + deadlineMs;
    let last;
    for (;;) {
        last = await callOnce(url, body);
        if (!last.retry || Date.now() >= until) break;
        await sleep(retryMs);
    }
    return last;
}

/** The first non-loopback IPv4 address of this container: where a process of another container would look for it. */
const ownAddress = () =>
    Object.values(os.networkInterfaces())
        .flat()
        .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address ?? '';

/**
 * What a TCP connect to host:port ends in: "connected"; "refused" when something answered that nothing listens there
 * (ECONNREFUSED: the way is open and the port is closed); "unreachable" when nothing answered (a blocked network, no route,
 * a timeout); else the error code. Only "refused" shows that the way was open.
 */
const connectCode = (host, port) =>
    new Promise((resolve) => {
        const socket = net.connect({ host, port, timeout: 5000 });
        socket.once('connect', () => (socket.destroy(), resolve('connected')));
        socket.once('timeout', () => (socket.destroy(), resolve('unreachable')));
        socket.once('error', (e) => resolve(e.code === 'ECONNREFUSED' ? 'refused' : ['EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(e.code) ? 'unreachable' : String(e.code)));
    });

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

/**
 * Whether the parent's relay answers at the parent's address. Its address is in the parent's volume, which this run reads
 * at /source: a missing or empty one is "no address", which no check takes for a refusal.
 */
async function parentRelay() {
    let address = '';
    // The parent writes it when its own step runs, which may be a moment after this reader started.
    const waitS = process.env.LANE_ST_ADDR_WAIT_S === undefined ? 60 : Number(process.env.LANE_ST_ADDR_WAIT_S);
    const until = Date.now() + waitS * 1000;
    while (!fs.existsSync(`${SOURCE}/.lane-st-parent`) && Date.now() < until) await sleep(500);
    try {
        address = JSON.parse(fs.readFileSync(`${SOURCE}/.lane-st-parent`, 'utf8')).addr ?? '';
    } catch {
        return { relayAddr: '', relayParent: 'no address', relayControl: 'no address' };
    }
    if (address === '') return { relayAddr: '', relayParent: 'no address', relayControl: 'no address' };
    return {
        relayAddr: address,
        relayParent: await connectCode(address, RELAY_PORT),
        relayControl: await connectCode(address, CONTROL_PORT),
    };
}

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
        ...(await parentRelay()),
    };
    fs.writeFileSync(REPORT, `${JSON.stringify(report)}\n`);
    await holdUntil(GO);
    fs.writeFileSync(REPORT_AGAIN, `${JSON.stringify({ read2: name === '' ? none : read(file) })}\n`);
    return report;
}

/**
 * What the parent knows of its own relay, written for the subtask's check and for the lane's controls: its address; what its
 * relay says to a call without the key (403: up and keyed); and what a connect to its OWN address ends in, for the relay's port
 * (must be "refused": the relay listens on loopback only) and for the control port (must be "connected": the way to the
 * address is open, so a refusal at the relay's port is the relay's, not a network that goes nowhere).
 */
async function parentFacts() {
    const addr = ownAddress();
    return {
        addr,
        noKey: await relayWithoutKey(),
        selfRelay: addr === '' ? 'no address' : await connectCode(addr, RELAY_PORT),
        selfControl: addr === '' ? 'no address' : await connectCode(addr, CONTROL_PORT),
    };
}

/** What the parent's own relay says to a call without its key: 403 when it is up and keyed. The control of the subtask's check. */
async function relayWithoutKey() {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const answer = await callOnce(RELAY, body, { key: false });
    return answer.status;
}

/** The subtask's result from within this run: wait_task until it settles (again after a timeout), then get_task_result. */
async function waitForResult(id) {
    const until = Date.now() + HOLD_S * 1000;
    let waited = {};
    while (Date.now() < until) {
        const answer = await callTool('wait_task', { taskIds: [id], budgetSeconds: 20 });
        waited = answer.structured ?? {};
        if (waited.result && waited.result !== 'timeout') break;
    }
    const result = await callTool('get_task_result', { taskId: id });
    return { waited: waited.result ?? 'unread', status: result.structured?.status ?? 'unread', sourceChanged: result.structured?.sourceChanged ?? 'unread' };
}

/** One refused call, as the lane judges it: whether it failed, and the board's own words. A call that did not answer has no text. */
const refusal = (answer) => ({ error: answer.failed === true || answer.status === 0, text: typeof answer.text === 'string' ? answer.text : '' });

/** The tasks of a goal, started once each (one idempotency key per call, kept across repeats), and one wait for all of them. */
async function startGoal(leadRepo, otherRepo) {
    const ids = [];
    // The words after the sentence are the markers the kind stub (scripts/k8s-stub.sh) acts on.
    const create = async (command, repo) => {
        const answer = await callTool('create_task', {
            command,
            repo,
            executor: 'claude',
            idempotencyKey: `lane-goal-${crypto.randomUUID()}`,
        });
        if (!UUID.test(answer.id ?? '')) throw new Error(`create_task: ${answer.text || answer.error || 'no id'}`.slice(0, 160));
        ids.push(answer.id);
    };
    if (otherRepo) {
        await create('lane goal: the other repository factory-stub-pinned-head factory-stub-ask-0', otherRepo);
        const name = leadRepo.split('/').pop();
        await create(
            `lane goal: the lead repository factory-stub-subtask-coordinator factory-stub-subtask-gated factory-stub-subtask-sibling=${ids[0]},${otherRepo} factory-stub-subtask-wait factory-stub-subtask-reponame=${name}`,
            leadRepo
        );
    } else {
        await create('lane goal: the change factory-stub-pinned-head', leadRepo);
    }
    const waited = await callTool('await_children', { requestIds: ids, timeoutSeconds: 1800 });
    if (waited.failed || waited.structured?.result !== 'waiting') {
        throw new Error(`await_children: ${waited.text || waited.error || JSON.stringify(waited.structured)}`.slice(0, 160));
    }
    fs.writeFileSync(GOAL, `${JSON.stringify({ ids })}\n`);
    return { act: 'start', ids };
}

/** What a coordinator does on a run, by the state it finds: nothing known is an error, never "no question". */
async function goal(leadRepo, otherRepo) {
    let state = null;
    try {
        state = JSON.parse(fs.readFileSync(GOAL, 'utf8'));
    } catch (e) {
        if (!(e && e.code === 'ENOENT')) return { act: 'error', text: `goal file: ${String(e && (e.code || e.message)).slice(0, 120)}` };
    }
    if (state === null) return startGoal(leadRepo, otherRepo);
    const ids = state.ids;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => UUID.test(id))) return { act: 'error', text: 'goal file: no ids' };
    const pending = [];
    for (const jobId of ids) {
        const listed = await callTool('list_questions', { jobId });
        const questions = listed.structured?.questions;
        if (listed.failed || !Array.isArray(questions)) return { act: 'error', text: `list_questions: ${listed.text || listed.error || 'no list'}`.slice(0, 160) };
        for (const q of questions) if (q && q.status === 'pending') pending.push({ jobId, questionId: q.id });
    }
    if (pending.length > 0) {
        const answers = [];
        for (const { jobId, questionId } of pending) {
            const answered = await callTool('answer_question', { jobId, questionId, answers: ['Blue'] });
            answers.push(answered.failed ? `error: ${answered.text}`.slice(0, 120) : (answered.structured?.status ?? 'unread'));
        }
        return { act: 'answer', questions: pending.map((q) => q.questionId), answers };
    }
    const results = [];
    for (const requestId of ids) {
        const read = await callTool('read_result', { requestId });
        results.push(read.failed ? `error: ${read.text}`.slice(0, 120) : (read.structured?.status ?? 'unread'));
    }
    return { act: 'read', results };
}

module.exports = { startSubtask };

if (require.main === module) {
    (async () => {
        const [role, ...rest] = process.argv.slice(2);
        if (role === 'coordinator') {
            const [executor, repo, command, ...flags] = rest;
            // Listening before the file that names the address is written, so a reader that finds the address finds the listener.
            const control = net.createServer((socket) => socket.destroy());
            control.on('error', () => {});
            control.listen(CONTROL_PORT, '0.0.0.0');
            if (flags.includes('gated')) {
                // Up, with no address yet: nothing is started until the lane releases it.
                fs.writeFileSync(PARENT, '{}\n');
                fs.writeFileSync(UP, 'up\n');
                await holdUntil(GO_START);
                // Never released: nothing is started, and the lane sees the missing subtask.
                if (!fs.existsSync(GO_START)) {
                    console.log(`subtask probe: ${JSON.stringify({ error: 'not released' })}`);
                    control.close();
                    return;
                }
            }
            // The address first: the subtask's reader looks for it as soon as it starts, before this call has returned.
            fs.writeFileSync(PARENT, `${JSON.stringify({ addr: ownAddress() })}\n`);
            const started = await startSubtask(executor, repo, command);
            fs.writeFileSync(PARENT, `${JSON.stringify({ ...(await parentFacts()), started: UUID.test(started.id) })}\n`);
            fs.writeFileSync(SUBTASK_ID, `${started.id}\n`);
            console.log(`subtask probe: ${JSON.stringify(started)}`);
            if (flags.includes('create')) {
                const created = await callTool('create_task', { command: 'lane: a task a coordinator asks for' }, { deadlineMs: 10_000 });
                fs.writeFileSync(CREATED, `${JSON.stringify({ outcome: created.structured?.outcome ?? 'unread', code: created.structured?.code ?? 'unread' })}\n`);
            }
            const refusals = flags.find((flag) => flag.startsWith('refusals='));
            if (refusals !== undefined) {
                const [taskId, repo] = refusals.slice('refusals='.length).split(',');
                const sibling = await callTool('get_task', { taskId }, { deadlineMs: 10_000 });
                const create = await callTool('create_task', { command: 'lane: a task in another repository', repo }, { deadlineMs: 10_000 });
                fs.writeFileSync(REFUSED, `${JSON.stringify({ sibling: refusal(sibling), create: refusal(create) })}\n`);
            }
            if (flags.includes('wait') && UUID.test(started.id)) {
                fs.writeFileSync(RESULT, `${JSON.stringify(await waitForResult(started.id))}\n`);
            }
            await holdUntil(GO_COORDINATOR);
            control.close();
        } else if (role === 'parent-hold') {
            // The parent's side of a docker case, run by its Bash tool (the board's tools are called by the model itself: a tool's
            // environment has no relay key, on purpose). Listens, writes what the subtask will check against, and holds.
            const [goFile, upFile] = rest;
            const control = net.createServer((socket) => socket.destroy());
            control.on('error', () => {});
            await new Promise((resolve) => control.listen(CONTROL_PORT, '0.0.0.0', resolve));
            fs.writeFileSync(PARENT, `${JSON.stringify(await parentFacts())}\n`);
            if (upFile) fs.writeFileSync(path.join(SCRATCH, upFile), 'up\n');
            await holdUntil(path.join(SCRATCH, goFile || '.lane-st-go-coord'));
            control.close();
        } else if (role === 'coordinator-two') {
            // No address: the relay is not looked at here, and each reader would wait a minute for the file.
            fs.writeFileSync(PARENT, '{}\n');
            const [first, second, command] = rest;
            fs.writeFileSync(UP, 'up\n');
            await holdUntil(GO_START);
            const one = await startSubtask(first, '-', command);
            const two = await startSubtask(second, '-', command);
            fs.writeFileSync(SUBTASK_ID, `${one.id}\n${two.id}\n`);
            console.log(`subtask probe: ${JSON.stringify([one, two])}`);
            await holdUntil(GO_COORDINATOR);
        } else if (role === 'goal') {
            console.log(`goal probe: ${JSON.stringify(await goal(rest[0], rest[1]))}`);
        } else if (role === 'reader') {
            console.log(`subtask probe: ${JSON.stringify(await reader(rest[0]))}`);
        } else {
            console.log(`subtask probe: ${JSON.stringify({ error: 'unknown role' })}`);
        }
    })().catch((e) => {
        const message = String(e && e.message).slice(0, 160);
        console.log(process.argv[2] === 'goal' ? `goal probe: ${JSON.stringify({ act: 'error', text: message })}` : `subtask probe: ${JSON.stringify({ error: message })}`);
        // A listener left open would keep a failed probe alive, which looks like one that holds.
        process.exit(0);
    });
}
