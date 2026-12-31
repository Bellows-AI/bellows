#!/usr/bin/env node
// Extract one executor-neutral evidence document (schema.v1.json) from a finished task.
//
//   node extract.mjs --board <investigate.json>   the JSON `bellows job investigate <id> --json` prints
//   node extract.mjs --local <session.jsonl>      one Claude Code session transcript
//
// Prints the document to stdout. No clock, no network, stable ordering: the same input prints the
// same bytes. A fact the source does not carry is `{state: 'unmeasured', reason}`, never 0.
// Exit: 0 printed, 2 usage or unreadable input.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PRICES = JSON.parse(readFileSync(new URL('../cost/prices.v1.json', import.meta.url), 'utf8'));
const TOKENS_PER_PRICE_UNIT = 1e6;
const USD_DECIMALS = 1e6;
const MODEL_SEPARATOR = '+';
const NO_VARIANT = 'the source records no executor, model or skill version';

const SCHEMA_VERSION = 1;
const MEASURED = 'measured';
const UNMEASURED = 'unmeasured';
const ACTOR = { human: 'human', automation: 'automation', agent: 'agent', system: 'system', unknown: 'unknown' };
const ANSWERER_RECORDED = 'recorded';
const ANSWERER_NOT_RECORDED = 'no answerer recorded';
const GATE_KIND = 'gate';
const DEADLINE_PATTERN = /the gate exceeded its (\d+)ms deadline/;
const INFRA_KINDS = new Set(['timeout', 'cache_lost', 'services', 'runner_error']);
const INFRA_CAUSES = new Set(['transport', 'environment']);
const ENDED_BAD = new Set(['failed', 'stopped', 'dead']);
const INTERRUPTION_KINDS = [
    ['nodeLoss', 'node_loss'],
    ['leaseExpired', 'lease_expired'],
    ['daemonLoss', 'daemon_loss'],
    ['orgSuspended', 'org_suspended'],
    ['blocked', 'hand_back'],
    ['requirement', 'hand_back'],
];
const WRAPPERS = [
    '<command-name>',
    '<command-message>',
    '<local-command-',
    '<system-reminder>',
    '<task-notification>',
    '[SYSTEM NOTIFICATION',
];
const INTERRUPT_MARK = '[Request interrupted by user]';
const ASK_TOOL = 'AskUserQuestion';
const COMMIT_PATTERN = /\bgit\s+commit\b/;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const BASH_TOOL = 'Bash';
// A Bash call that runs tests or a gate: a runner by name, a package test script, or 
// A call that only reads a stored report or lists what exists runs nothing, whatever pattern matched it.
const READ_ONLY_COMMAND = /\s--(last|list|help)\b/;
const VERIFY_FLAG = '--verify-command';
const TEST_COMMAND = /\b(vitest|jest|pytest|mocha|go\s+test|cargo\s+test|npm\s+(run\s+)?test\S*)\b|playwright\s+test/;
const DOC_FILE = /\.(md|mdx|txt|rst)$/i;
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]*$|_test\.[^/]+$/;
const STOP = {
    finished: 'finished',
    asked: 'asked',
    gateFailed: 'gate_failed',
    byPerson: 'stopped_by_person',
    infrastructure: 'infrastructure',
    unknown: 'unknown',
};
const END_TURN = 'end_turn';

const known = (value) => ({ state: MEASURED, value });
const unknown = (reason) => ({ state: UNMEASURED, reason });
const text = (v) => (typeof v === 'string' && v !== '' ? v : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const ms = (from, to) => {
    const a = Date.parse(from);
    const b = Date.parse(to);
    return Number.isNaN(a) || Number.isNaN(b) || b < a ? null : b - a;
};
const orUnknown = (v, reason) => (v === null || v === undefined ? unknown(reason) : known(v));
const firstLine = (s) => String(s ?? '').split('\n')[0].slice(0, 120);

/** Sum measured parts; one unmeasured part (or none at all) leaves the sum unmeasured. */
function sumOf(parts, reasonWhenEmpty) {
    if (parts.length === 0) return unknown(reasonWhenEmpty);
    const bad = parts.find((p) => p.state !== MEASURED);
    if (bad) return unknown(bad.reason);
    return known(parts.reduce((total, p) => total + p.value, 0));
}

/** Order events by instant (undated last), ties by the order they were found; number them. */
function finishEvents(events) {
    const order = events.map((event, i) => ({ event, i }));
    order.sort((x, y) => {
        const a = x.event.at;
        const b = y.event.at;
        if (a !== b) {
            if (a === null) return 1;
            if (b === null) return -1;
            return Date.parse(a) - Date.parse(b);
        }
        return x.i - y.i;
    });
    return order.map(({ event }, seq) => ({ seq, ...event }));
}

/** Every path whose value is unmeasured, in document order. */
function unmeasuredPaths(node, path = '', out = []) {
    if (Array.isArray(node)) node.forEach((item, i) => unmeasuredPaths(item, `${path}[${i}]`, out));
    else if (node && typeof node === 'object') {
        if (node.state === UNMEASURED) out.push(path);
        else for (const [key, value] of Object.entries(node)) unmeasuredPaths(value, path ? `${path}.${key}` : key, out);
    }
    return out;
}

/** Dollars for the usage of each message at its own model's price; one unpriced model leaves it unmeasured. */
function usdOf(messages) {
    if (messages.length === 0) return unknown('no assistant entry carries usage');
    let total = 0;
    for (const { model, usage } of messages) {
        const price = model === null ? undefined : PRICES.models[model];
        if (price === undefined) return unknown(model === null ? 'a message records no model' : `model ${model} is not in price table v${PRICES.version}`);
        const n = (key) => num(usage[key]) ?? 0;
        total += (n('input_tokens') * price.input + n('output_tokens') * price.output + n('cache_read_input_tokens') * price.cacheRead + n('cache_creation_input_tokens') * price.cacheCreation) / TOKENS_PER_PRICE_UNIT;
    }
    return { state: MEASURED, value: Math.round(total * USD_DECIMALS) / USD_DECIMALS, priceTable: { version: PRICES.version, date: PRICES.date } };
}

const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheCreation'];
const BOARD_USAGE_KEYS = { input: 'input_tokens', output: 'output_tokens', cacheRead: 'cache_read_input_tokens', cacheCreation: 'cache_creation_input_tokens' };

/**
 * Tokens and priced dollars of a board task, from the per-model usage each run reports (`runtime.modelUsage`).
 * Measured only when every run that did work reports usage and every counter is a count: a run with no report
 * (null, absent or an empty list) is unmeasured, never zero, and so is a counter the executor did not report.
 */
function boardUsage(thread) {
    const missing = (reason) => ({ tokens: unknown(reason), usd: unknown(reason) });
    const messages = [];
    for (const run of thread) {
        const usage = run.runtime?.modelUsage;
        if (!Array.isArray(usage) || usage.length === 0) {
            // A run that took no agent turn used no model: nothing to report is the true answer.
            if (run.agentTurns === 0) continue;
            return missing(`run ${run.id} reports no model usage`);
        }
        for (const entry of usage) {
            const counts = Object.fromEntries(TOKEN_KEYS.map((key) => [key, num(entry?.[key])]));
            const absent = TOKEN_KEYS.find((key) => counts[key] === null);
            if (absent) return missing(`run ${run.id} reports no ${absent} tokens for model ${text(entry?.model) ?? 'unknown'}`);
            messages.push({ model: text(entry.model), usage: Object.fromEntries(TOKEN_KEYS.map((key) => [BOARD_USAGE_KEYS[key], counts[key]])) });
        }
    }
    if (messages.length === 0) return missing('no run reports model usage');
    const total = (key) => messages.reduce((sum, { usage }) => sum + usage[BOARD_USAGE_KEYS[key]], 0);
    return {
        tokens: known(Object.fromEntries(TOKEN_KEYS.map((key) => [key, total(key)]))),
        usd: usdOf(messages),
    };
}

const noVariant = () => ({ executor: unknown(NO_VARIANT), model: unknown(NO_VARIANT), skillVersion: unknown(NO_VARIANT) });

function withCompleteness(doc) {
    return { ...doc, completeness: { unmeasured: unmeasuredPaths(doc) } };
}

// ---------------------------------------------------------------------------------------- board

// A run that failed on a gate is its own class whatever the cause: only a grader holding the diff can
// say whether the failing gate was the agent's work, so neither `agent` nor `infrastructure` is claimed.
const failureOf = (run) => {
    const kind = text(run.failureKind);
    const cause = text(run.failureCause);
    const onGate = kind === GATE_KIND;
    const infra = run.status === 'dead' || INFRA_KINDS.has(kind) || (!onGate && INFRA_CAUSES.has(cause));
    let cls = 'none';
    if (infra) cls = 'infrastructure';
    else if (onGate) cls = 'gate';
    else if (run.status === 'failed') cls = kind === null ? 'unmeasured' : 'agent';
    const failed = onGate && Array.isArray(run.gates) ? run.gates.find((g) => g.status === 'failed') : null;
    return { class: cls, kind, cause, gate: text(failed?.name) };
};

/** Why a run ended, from what the source recorded; a run that fits no class stays `unknown`. */
const stopReasonOf = (run, failure) => {
    if (run.status === 'stopped' && run.stoppedBy) return STOP.byPerson;
    if (failure.class === 'infrastructure') return STOP.infrastructure;
    if (failure.class === 'gate') return STOP.gateFailed;
    if ((run.questions ?? []).some((q) => !text(q.answeredAt))) return STOP.asked;
    if (run.status === 'succeeded') return STOP.finished;
    return STOP.unknown;
};

const runActor = (run) => {
    if (text(run.workflowNode)) return ACTOR.automation;
    return run.author?.login ? ACTOR.human : ACTOR.unknown;
};

function gateFacts(run, runId, attemptOf) {
    return run.gates.map((g, index) => {
        const attempt = (attemptOf.get(g.name) ?? 0) + 1;
        attemptOf.set(g.name, attempt);
        const stamped = text(g.startedAt) && text(g.finishedAt);
        const reused = Boolean(g.reused);
        const ran = (g.status === 'passed' || g.status === 'failed') && !reused;
        // An absent `moreFailures` means none were cut off; a malformed one leaves the count unknown.
        const more = g.result?.moreFailures === undefined || g.result.moreFailures === null ? 0 : num(g.result.moreFailures);
        const failures = Array.isArray(g.result?.failures) && more !== null ? g.result.failures.length + more : null;
        const evidence = [`run:${runId}/gate:${g.name}#${index}`];
        // A deadline kill: the executor's flag when it sent one, else the sentence in the gate's output.
        const deadlineText = ran ? DEADLINE_PATTERN.exec(String(g.output ?? '')) : null;
        const timeoutMs = num(g.timeoutMs) ?? (deadlineText ? Number(deadlineText[1]) : null);
        const killed = g.timedOut === true || deadlineText !== null;
        if (deadlineText && g.timedOut !== true) evidence.push(`${evidence[0]}/output`);
        const noStamps = reused ? 'the gate was reused, not run' : 'the gate has no recorded start and finish';
        let timedOut = unknown(noStamps);
        if (killed) timedOut = known(true);
        else if (stamped) timedOut = known(false);
        let durationMs = unknown(noStamps);
        if (stamped) durationMs = orUnknown(ms(g.startedAt, g.finishedAt), 'the gate stamps are out of order');
        // Unstamped but killed at its deadline: ran at least that long. Never the duration itself.
        const lowerBound = !stamped && ran && killed && timeoutMs !== null ? known(timeoutMs) : unknown('the gate was not killed at a known deadline');
        return {
            run: runId,
            name: g.name,
            attempt,
            status: String(g.status),
            startedAt: orUnknown(text(g.startedAt), 'the gate has no start stamp'),
            finishedAt: orUnknown(text(g.finishedAt), 'the gate has no finish stamp'),
            durationMs,
            durationLowerBoundMs: lowerBound,
            timeoutMs: orUnknown(timeoutMs, 'the gate recorded no deadline'),
            timedOut,
            exitCode: 'exitCode' in g ? known(g.exitCode ?? null) : unknown('the gate recorded no exit code'),
            failedTests: orUnknown(failures, 'the gate recorded no test result'),
            reused,
            ran,
            evidence,
        };
    });
}

// A run's `[createdAt, finishedAt]` in epoch ms, or null when either stamp is missing or unparseable.
// `startedAt` is the start of the latest claim: an interruption (drain, lost pod, expired lease) claims the
// run again and moves it, so only `createdAt` bounds everything the run did.
function windowOf(run) {
    const from = Date.parse(text(run.createdAt) ?? '');
    const to = Date.parse(text(run.finishedAt) ?? '');
    return Number.isNaN(from) || Number.isNaN(to) ? null : { from, to };
}
const inWindow = (at, window) => {
    const t = Date.parse(text(at) ?? '');
    return !Number.isNaN(t) && t >= window.from && t <= window.to;
};

export function extractBoard(input) {
    const data = input?.data ?? input;
    if (!data || !Array.isArray(data.thread) || data.thread.length === 0) {
        throw new Error('no data.thread array in the investigate input');
    }
    const enrichment = input.enrichment ?? {};
    const commits = Array.isArray(enrichment.commits) ? enrichment.commits : null;
    const thread = [...data.thread].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
    // A commit belongs to the run whose window holds it; in two windows (they should not overlap) the later run.
    const windows = thread.map(windowOf);
    const ownerOf = (commits ?? []).map((c) => windows.findLastIndex((w) => w && inWindow(c.at, w)));

    const runs = [];
    const gates = [];
    const attemptOf = new Map();
    const events = [];
    const questions = [];
    const interruptions = [];
    let gatesSeen = false;
    const gateMsParts = [];
    const bound = { ms: 0, uncovered: 0, unlistedRuns: 0 };
    let publication = null;
    let doneEvent = null;

    thread.forEach((run, index) => {
        const id = String(run.id);
        const prev = runs[index - 1];
        const failure = failureOf(run);
        const actor = runActor(run);
        let kind = 'first';
        if (prev) {
            if (prev.failure.class === 'infrastructure') kind = 'rerun';
            else if (ENDED_BAD.has(prev.status)) kind = 'retry';
            else kind = 'follow_up';
        }
        let newCommit = unknown('no commits supplied for the task (supply enrichment.commits)');
        if (commits && !windows[index]) newCommit = unknown('the run has no creation or finish stamp to place a commit in');
        else if (commits) newCommit = known(ownerOf.includes(index));
        runs.push({
            id,
            index,
            kind,
            actor,
            status: String(run.status),
            createdAt: orUnknown(text(run.createdAt), 'the run has no creation stamp'),
            startedAt: orUnknown(text(run.startedAt), 'the run never started'),
            finishedAt: orUnknown(text(run.finishedAt), 'the run has not finished'),
            wallClockMs: orUnknown(num(run.wallClockMs), 'no wall clock was banked for the run'),
            costUsd: orUnknown(num(run.runtime?.costUsd), 'the run reports no dollar cost'),
            setupMs: orUnknown(num(run.setupMs), 'no setup time recorded for the run'),
            agentTurns: orUnknown(num(run.agentTurns), 'no agent turns were counted for the run'),
            failure,
            stopReason: stopReasonOf(run, failure),
            newCommit,
            evidence: [`run:${id}`],
        });

        events.push({
            at: text(run.createdAt),
            type: index === 0 ? 'task_created' : kind,
            actor,
            detail: { command: firstLine(run.command) },
            evidence: [`run:${id}`],
        });
        if (text(run.finishedAt)) {
            events.push({ at: run.finishedAt, type: 'run_finished', actor: ACTOR.system, detail: { status: String(run.status) }, evidence: [`run:${id}`] });
        }
        if (run.status === 'stopped' && run.stoppedBy) {
            events.push({ at: text(run.finishedAt), type: 'stop', actor: ACTOR.human, detail: {}, evidence: [`run:${id}`] });
        }
        if (run.doneBy && !doneEvent) {
            doneEvent = { at: text(run.doneAt), type: 'done_marked', actor: ACTOR.human, detail: {}, evidence: [`run:${id}`] };
        }
        if (run.publication && !publication) {
            publication = { url: text(run.publication.prUrl), id };
            events.push({ at: null, type: 'pr_published', actor: ACTOR.agent, detail: { prNumber: run.publication.prNumber ?? null }, evidence: [`run:${id}`] });
        }

        if (Array.isArray(run.gates)) {
            gatesSeen = true;
            const facts = gateFacts(run, id, attemptOf);
            for (const g of facts) {
                const { ran, ...fact } = g;
                gates.push(fact);
                if (ran) {
                    gateMsParts.push(g.durationMs);
                    if (g.durationMs.state === MEASURED) bound.ms += g.durationMs.value;
                    else if (g.durationLowerBoundMs.state === MEASURED) bound.ms += g.durationLowerBoundMs.value;
                    else bound.uncovered += 1;
                }
                if (text(g.finishedAt.value)) {
                    events.push({ at: g.finishedAt.value, type: 'gate_finished', actor: ACTOR.system, detail: { name: g.name, status: g.status }, evidence: g.evidence });
                }
            }
        } else {
            gateMsParts.push(unknown(`run ${id} carries no gate list`));
            bound.unlistedRuns += 1;
        }

        (run.questions ?? []).forEach((q, qi) => {
            const qid = String(q.id);
            const answered = text(q.answeredAt);
            const evidence = [`run:${id}/question:${qid}#${qi}`];
            // A task above answered (`answeredByTask`, no person): the actor is an agent, never a human.
            const byTask = !q.answeredBy && Boolean(q.answeredByTask);
            const answerer = byTask ? ACTOR.agent : ACTOR.human;
            if (answered && (q.answeredBy || byTask)) evidence.push(`${evidence[0]}/answeredBy`);
            questions.push({
                id: qid,
                run: id,
                askedAt: q.askedAt,
                answeredAt: answered ? known(answered) : unknown(`the question is ${q.status}`),
                // A deployment without sign-in records no answerer; an answer is still a person's.
                answeredBy: answered ? known(answerer) : unknown(`the question is ${q.status}`),
                answeredByBasis: !answered ? null : q.answeredBy || byTask ? ANSWERER_RECORDED : ANSWERER_NOT_RECORDED,
                waitMs: answered ? orUnknown(ms(q.askedAt, answered), 'the question stamps are out of order') : unknown(`the question is ${q.status}`),
                evidence,
            });
            events.push({ at: q.askedAt, type: 'question_asked', actor: ACTOR.agent, detail: {}, evidence });
            if (answered) events.push({ at: answered, type: 'question_answered', actor: answerer, detail: {}, evidence });
        });

        (run.interruptions ?? []).forEach((it, ii) => {
            const flag = INTERRUPTION_KINDS.find(([key]) => it[key] === true);
            const evidence = [`run:${id}/interruption#${ii}`];
            interruptions.push({
                run: id,
                at: it.at,
                kind: flag ? flag[1] : 'interruption',
                reason: String(it.reason ?? ''),
                durationMs: unknown('investigate records the interruption instant only'),
                resumedAt: unknown('investigate records the interruption instant only'),
                evidence,
            });
            events.push({ at: it.at, type: 'interruption', actor: ACTOR.system, detail: {}, evidence });
        });
    });
    if (doneEvent) events.push(doneEvent);

    // Delivery is its own fact: the pull request's state, never the last run's status.
    const pr = enrichment.pr;
    const noState = unknown('investigate carries no pull request state (supply enrichment.pr)');
    if (pr?.mergedAt) {
        events.push({ at: pr.mergedAt, type: 'pr_merged', actor: ACTOR[pr.mergedBy] ?? ACTOR.unknown, detail: {}, evidence: ['enrichment:pr'] });
    }
    (pr?.reviewComments ?? []).forEach((c, i) => {
        // The comment's words and file, when enrich.mjs kept them, feed the review-finding lane.
        const detail = { ...(text(c.text) ? { text: c.text } : {}), ...(text(c.path) ? { path: c.path } : {}) };
        events.push({ at: text(c.at), type: 'review_comment', actor: ACTOR[c.actor] ?? ACTOR.unknown, detail, evidence: [`enrichment:pr/reviewComment#${i}`] });
    });
    const outside = ownerOf.flatMap((owner, i) => (owner === -1 ? [i] : []));
    // A commit is only "outside every run" when every run has a window to be outside of.
    const outsideRunCommits = !commits
        ? unknown('no commits supplied for the task (supply enrichment.commits)')
        : windows.every(Boolean)
          ? known(outside.length)
          : unknown('a run has no creation or finish stamp, so a commit cannot be placed outside every run');
    const delivery = {
        prUrl: publication?.url ? known(publication.url) : unknown('the thread has no publication'),
        prState: pr?.state ? known(pr.state) : noState,
        mergedAt: pr?.mergedAt ? known(pr.mergedAt) : pr?.state ? unknown('the pull request is not merged') : noState,
        mergedBy: pr?.mergedAt ? known(ACTOR[pr.mergedBy] ?? ACTOR.unknown) : pr?.state ? unknown('the pull request is not merged') : noState,
        ...(pr?.closedAt ? { closedAt: known(pr.closedAt) } : {}),
        outsideRunCommits,
        evidence: [...(publication ? [`run:${publication.id}`] : ['thread']), ...(outsideRunCommits.state === MEASURED ? outside.map((i) => `enrichment:commit#${i}`) : [])],
    };

    // The approval a workflow wait recorded: it rides every member of the thread, read from the last one that has it.
    const waiting = [...thread].reverse().find((r) => text(r.waitReason) || text(r.waitTerminalReason));
    const approvals = {
        state: MEASURED,
        value: waiting
            ? [{ reason: text(waiting.waitReason) ?? 'unknown', since: text(waiting.waitingSince), endedReason: text(waiting.waitTerminalReason), evidence: [`run:${waiting.id}`] }]
            : [],
    };

    const last = runs[runs.length - 1];
    const usage = boardUsage(thread);
    return withCompleteness({
        schemaVersion: SCHEMA_VERSION,
        source: { kind: 'board', id: text(thread[0].rootJobId) ?? runs[0].id },
        task: { startedAt: runs[0].createdAt, endedAt: last.finishedAt, evidence: [`run:${runs[0].id}`, `run:${last.id}`] },
        delivery,
        runs,
        gates: gatesSeen ? known(gates) : unknown('no run carries a gate list'),
        events: finishEvents(events),
        questions,
        interruptions,
        approvals,
        trace: unknown('investigate output carries no tool calls'),
        variant: noVariant(),
        cost: {
            wallClockMs: sumOf(runs.map((r) => r.wallClockMs), 'no runs'),
            setupMs: sumOf(runs.map((r) => r.setupMs), 'no runs'),
            gateMs: sumOf(gateMsParts, 'no gates'),
            gateMsLowerBound: gatesSeen ? known(bound) : unknown('no run carries a gate list'),
            agentTurns: sumOf(runs.map((r) => r.agentTurns), 'no runs'),
            ...usage,
        },
    });
}

// ---------------------------------------------------------------------------------------- local

const blocksOf = (entry) => (Array.isArray(entry.message?.content) ? entry.message.content : []);

function isPersonMessage(entry) {
    if (entry.type !== 'user' || entry.isMeta === true || entry.isCompactSummary === true) return false;
    const content = entry.message?.content;
    let body;
    if (typeof content === 'string') body = content;
    else {
        const blocks = blocksOf(entry);
        if (blocks.some((b) => b.type === 'tool_result')) return false;
        body = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        if (!blocks.some((b) => b.type === 'text')) return false;
    }
    const start = body.trimStart();
    return !WRAPPERS.some((w) => start.startsWith(w)) && !start.startsWith(INTERRUPT_MARK);
}

const bodyOf = (entry) => {
    const content = entry.message?.content;
    if (typeof content === 'string') return content;
    return blocksOf(entry).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
};

const fileClassOf = (path) => {
    if (DOC_FILE.test(path)) return 'doc';
    return TEST_FILE.test(path) ? 'test' : 'code';
};

/** The edits and test runs of a transcript, in call order, each test run with its result. */
function traceOf(kept, verifyCommands) {
    const isTestRun = (command) =>
        (TEST_COMMAND.test(command) || verifyCommands.some((pattern) => pattern.test(command))) && !READ_ONLY_COMMAND.test(command);
    const results = new Map();
    for (const { entry } of kept) {
        if (entry.type !== 'user') continue;
        for (const b of blocksOf(entry)) if (b.type === 'tool_result') results.set(b.tool_use_id, b);
    }
    const trace = [];
    for (const { line, entry } of kept) {
        if (entry.type !== 'assistant') continue;
        for (const block of blocksOf(entry)) {
            if (block.type !== 'tool_use') continue;
            const base = { seq: trace.length, at: entry.timestamp, evidence: [`line:${line}`] };
            if (EDIT_TOOLS.has(block.name)) {
                const path = text(block.input?.file_path) ?? text(block.input?.notebook_path);
                if (path) trace.push({ ...base, kind: 'edit', fileClass: fileClassOf(path), outcome: null });
            } else if (block.name === BASH_TOOL && isTestRun(String(block.input?.command ?? ''))) {
                const result = results.get(block.id);
                let outcome = 'unknown';
                if (result) outcome = result.is_error === true ? 'failed' : 'passed';
                trace.push({ ...base, kind: 'test_run', fileClass: null, outcome });
            }
        }
    }
    return trace;
}

/** An entry of the agent's own work: an assistant message, the result of a tool it called, or the interrupt that cut it off. */
const isAgentEntry = (entry) =>
    entry.type === 'assistant' ||
    (entry.type === 'user' &&
        entry.isMeta !== true &&
        (blocksOf(entry).some((b) => b.type === 'tool_result') || bodyOf(entry).trimStart().startsWith(INTERRUPT_MARK)));

// Every boundary of a local session comes from these: the agent's own entries, never a meta or notification
// entry, never one that is not later than the instant it bounds, never one past the next person message.

// `since` is required: a boundary with no instant to be later than cannot be checked, so a call without one throws.
const requireSince = (since) => {
    if (!text(since)) throw new Error('an agent-entry boundary needs the instant it must not precede');
};

/** The first agent entry of `kept` strictly after `line` and before `limit`, if it is not earlier than `since`; else null. */
const nextAgentEntry = (kept, line, limit, since) => {
    requireSince(since);
    const next = kept.find((k) => k.line > line && k.line < limit && isAgentEntry(k.entry));
    return next && ms(since, next.entry.timestamp) !== null ? next : null;
};

/** The last agent entry of `kept` strictly after `after` and before `before`, if it is not earlier than `since`; else null. */
const lastAgentEntry = (kept, after, before, since) => {
    requireSince(since);
    const last = kept.findLast((k) => k.line > after && k.line < before && isAgentEntry(k.entry));
    return last && ms(since, last.entry.timestamp) !== null ? last : null;
};

export function extractLocal(lines, verifyCommands = []) {
    const all = [];
    lines.forEach((raw, i) => {
        if (raw.trim() === '') return;
        try {
            all.push({ line: i + 1, entry: JSON.parse(raw) });
        } catch {
            throw new Error(`line ${i + 1} is not JSON`);
        }
    });
    const kept = all.filter(({ entry }) => (entry.type === 'user' || entry.type === 'assistant') && entry.isSidechain !== true && text(entry.timestamp));
    if (kept.length === 0) throw new Error('no user or assistant entries in the transcript');
    const first = kept[0];
    const last = kept[kept.length - 1];
    const sessionId = text(all.find(({ entry }) => text(entry.sessionId))?.entry.sessionId);
    const runId = sessionId ?? 'session';
    const events = [];

    // Questions: an AskUserQuestion tool_use and the entry holding its tool_result.
    const questions = [];
    for (const { line, entry } of kept) {
        if (entry.type !== 'assistant') continue;
        for (const block of blocksOf(entry)) {
            if (block.type !== 'tool_use' || block.name !== ASK_TOOL) continue;
            const answer = kept.find((k) => k.entry.type === 'user' && blocksOf(k.entry).some((b) => b.type === 'tool_result' && b.tool_use_id === block.id));
            const evidence = [`line:${line}`];
            if (answer) evidence.push(`line:${answer.line}`);
            const wait = answer ? ms(entry.timestamp, answer.entry.timestamp) : null;
            questions.push({
                id: String(block.id),
                run: runId,
                askedAt: entry.timestamp,
                answeredAt: answer ? known(answer.entry.timestamp) : unknown('no tool_result answers the question'),
                answeredBy: answer ? known(ACTOR.human) : unknown('no tool_result answers the question'),
                answeredByBasis: answer ? ANSWERER_NOT_RECORDED : null,
                waitMs: orUnknown(wait, 'no tool_result answers the question'),
                evidence,
            });
            events.push({ at: entry.timestamp, type: 'question_asked', actor: ACTOR.agent, detail: {}, evidence: [`line:${line}`] });
            if (answer) events.push({ at: answer.entry.timestamp, type: 'question_answered', actor: ACTOR.human, detail: {}, evidence: [`line:${answer.line}`] });
        }
    }

    // Commits: `git commit` in a Bash call.
    const commits = [];
    for (const { line, entry } of kept) {
        if (entry.type !== 'assistant') continue;
        for (const block of blocksOf(entry)) {
            if (block.type === 'tool_use' && block.name === 'Bash' && COMMIT_PATTERN.test(String(block.input?.command ?? ''))) {
                commits.push(line);
                events.push({ at: entry.timestamp, type: 'commit', actor: ACTOR.agent, detail: {}, evidence: [`line:${line}`] });
            }
        }
    }

    // Person messages: the first is the request, each later one a follow-up; each spans to the next.
    const people = kept.filter(({ entry }) => isPersonMessage(entry));
    let workedMs = 0;
    // An API error is downtime until the agent's next entry, before the next person message. Without one,
    // or one earlier than the error, the recovery and the downtime are unmeasured.
    const downtimes = kept.flatMap(({ line, entry }) => {
        if (entry.type !== 'assistant' || entry.isApiErrorMessage !== true) return [];
        const nextPerson = people.find((p) => p.line > line)?.line ?? Number.POSITIVE_INFINITY;
        const resumed = nextAgentEntry(kept, line, nextPerson, entry.timestamp);
        return [{ line, entry, resumed, at: Date.parse(entry.timestamp), ms: resumed ? ms(entry.timestamp, resumed.entry.timestamp) : null }];
    });
    let workedWhy = null;
    people.forEach((p, i) => {
        const next = people[i + 1];
        // The agent's turn ends at its last message or tool result before the next person message. A meta
        // or notification entry that lands later is not the agent's, and what follows the turn is the person's time.
        const end = lastAgentEntry(kept, p.line, next?.line ?? Number.POSITIVE_INFINITY, p.entry.timestamp);
        if (!end) workedWhy = 'a request has no agent entry dated after it';
        else {
            const span = ms(p.entry.timestamp, end.entry.timestamp);
            const waits = questions
                .filter((q) => q.waitMs.state === MEASURED && Date.parse(q.askedAt) >= Date.parse(p.entry.timestamp) && Date.parse(q.askedAt) <= Date.parse(end.entry.timestamp))
                .reduce((total, q) => total + q.waitMs.value, 0);
            const endAt = Date.parse(end.entry.timestamp);
            const down = downtimes.filter((d) => d.line > p.line && (!next || d.line < next.line) && d.at < endAt);
            if (down.some((d) => d.ms === null)) workedWhy = 'an API error inside the work has no measured duration';
            else workedMs += Math.max(0, span - waits - down.reduce((total, d) => total + d.ms, 0));
            events.push({ at: end.entry.timestamp, type: 'turn_finished', actor: ACTOR.agent, detail: {}, evidence: [`line:${end.line}`] });
        }
        const inSpan = commits.some((c) => c > p.line && (!next || c < next.line));
        events.push({
            at: p.entry.timestamp,
            type: i === 0 ? 'task_created' : 'follow_up',
            actor: ACTOR.human,
            detail: { newCommit: inSpan, message: firstLine(bodyOf(p.entry)) },
            evidence: [`line:${p.line}`],
        });
    });
    for (const { line, entry } of kept) {
        if (entry.type === 'user' && !isPersonMessage(entry) && bodyOf(entry).trimStart().startsWith(INTERRUPT_MARK)) {
            events.push({ at: entry.timestamp, type: 'stop', actor: ACTOR.human, detail: {}, evidence: [`line:${line}`] });
        }
    }

    // Interruptions: an API or connection error entry, recovered by the agent's next entry.
    const interruptions = downtimes.map(({ line, entry, resumed, ms: downMs }) => {
        const noRecovery = 'the agent has no later entry before the next request, or it is dated earlier than the error';
        const evidence = [`line:${line}`];
        if (resumed) evidence.push(`line:${resumed.line}`);
        events.push({ at: entry.timestamp, type: 'interruption', actor: ACTOR.system, detail: {}, evidence: [`line:${line}`] });
        return {
            run: runId,
            at: entry.timestamp,
            kind: 'api_error',
            reason: firstLine(bodyOf(entry)),
            durationMs: orUnknown(downMs, noRecovery),
            resumedAt: resumed ? known(resumed.entry.timestamp) : unknown(noRecovery),
            evidence,
        };
    });

    // Delivery: the transcript names a pull request, never its state.
    const link = all.find(({ entry }) => entry.type === 'pr-link' && text(entry.prUrl));
    if (link) events.push({ at: text(link.entry.timestamp), type: 'pr_published', actor: ACTOR.agent, detail: { prNumber: link.entry.prNumber ?? null }, evidence: [`line:${link.line}`] });
    const noState = unknown('a local transcript carries no pull request state');

    // Usage: each assistant message id counted once.
    const seen = new Map();
    const models = new Map();
    for (const { entry } of kept) {
        const usage = entry.message?.usage;
        if (entry.type === 'assistant' && usage && typeof usage === 'object' && text(entry.message.id)) {
            seen.set(entry.message.id, usage);
            models.set(entry.message.id, text(entry.message.model));
        }
    }
    const messages = [...seen].map(([id, usage]) => ({ model: models.get(id), usage }));
    const modelIds = [...new Set(messages.map((m) => m.model).filter((m) => m !== null))].sort();
    // `input_tokens` and `output_tokens` are always sent; a cache counter that is absent means none. Any other
    // value that is not a count leaves the whole total unknown.
    const COUNTERS = [['input_tokens', true], ['output_tokens', true], ['cache_read_input_tokens', false], ['cache_creation_input_tokens', false]];
    const usageValid = [...seen.values()].every((u) => COUNTERS.every(([key, required]) => num(u[key]) !== null || (!required && (u[key] === undefined || u[key] === null))));
    const total = (key) => [...seen.values()].reduce((sum, u) => sum + (num(u[key]) ?? 0), 0);
    const turns = new Set(kept.filter(({ entry }) => entry.type === 'assistant' && entry.isApiErrorMessage !== true && text(entry.message?.id)).map(({ entry }) => entry.message.id));

    // The run ends at the agent's last entry, which must not precede the task's first entry.
    const lastAgent = lastAgentEntry(kept, 0, Number.POSITIVE_INFINITY, first.entry.timestamp);
    const lastEntry = lastAgent?.entry;
    const endedOnError = lastEntry?.isApiErrorMessage === true;
    // A request the agent never answered means it did not finish, whatever its last entry says.
    const unanswered = lastAgent !== null && people.some((p) => p.line > lastAgent.line);
    let stopReason = STOP.unknown;
    if (lastAgent === null) stopReason = STOP.unknown;
    else if (endedOnError) stopReason = STOP.infrastructure;
    else if (lastEntry?.type === 'user' && bodyOf(lastEntry).trimStart().startsWith(INTERRUPT_MARK)) stopReason = STOP.byPerson;
    else if (questions.some((q) => q.answeredAt.state !== MEASURED)) stopReason = STOP.asked;
    else if (!unanswered && lastEntry?.type === 'assistant' && lastEntry.message?.stop_reason === END_TURN) stopReason = STOP.finished;
    let wall = unknown('the transcript holds no person message');
    if (people.length > 0) wall = workedWhy === null ? known(workedMs) : unknown(workedWhy);
    const run = {
        id: runId,
        index: 0,
        kind: 'first',
        actor: ACTOR.human,
        status: 'unknown',
        createdAt: known(first.entry.timestamp),
        startedAt: known(first.entry.timestamp),
        finishedAt: lastAgent ? known(lastAgent.entry.timestamp) : unknown('the transcript holds no agent entry dated after its first entry'),
        wallClockMs: wall,
        setupMs: unknown('a local transcript records no setup'),
        agentTurns: known(turns.size),
        failure: endedOnError ? { class: 'infrastructure', kind: 'api_error', cause: null, gate: null } : { class: 'unmeasured', kind: null, cause: null, gate: null },
        stopReason,
        newCommit: known(commits.length > 0),
        evidence: [`line:${first.line}-${last.line}`],
    };

    return withCompleteness({
        schemaVersion: SCHEMA_VERSION,
        source: { kind: 'local', id: sessionId },
        task: { startedAt: run.createdAt, endedAt: run.finishedAt, evidence: run.evidence },
        delivery: {
            prUrl: link ? known(link.entry.prUrl) : unknown('the transcript has no pr-link entry'),
            prState: noState,
            mergedAt: noState,
            mergedBy: noState,
            outsideRunCommits: unknown('a local transcript carries no pull request commits'),
            evidence: link ? [`line:${link.line}`] : [run.evidence[0]],
        },
        runs: [run],
        gates: unknown('a local transcript carries no gate events'),
        events: finishEvents(events),
        questions,
        interruptions,
        approvals: unknown('a local transcript carries no workflow approval points'),
        trace: known(traceOf(kept, verifyCommands)),
        variant: { ...noVariant(), model: modelIds.length > 0 ? known(modelIds.join(MODEL_SEPARATOR)) : unknown('no assistant entry records a model') },
        cost: {
            wallClockMs: wall,
            setupMs: run.setupMs,
            gateMs: unknown('a local transcript carries no gate events'),
            gateMsLowerBound: unknown('a local transcript carries no gate events'),
            agentTurns: run.agentTurns,
            tokens:
                seen.size > 0 && usageValid
                    ? known({ input: total('input_tokens'), output: total('output_tokens'), cacheRead: total('cache_read_input_tokens'), cacheCreation: total('cache_creation_input_tokens') })
                    : unknown(seen.size > 0 ? 'an assistant entry carries a usage counter that is not a count' : 'no assistant entry carries usage'),
            usd: usageValid ? usdOf(messages) : unknown('an assistant entry carries a usage counter that is not a count'),
        },
    });
}

// ------------------------------------------------------------------------------------------ cli

export const main = (argv) => {
    const [mode, path, ...rest] = argv;
    const flagsOk = rest.length % 2 === 0 && rest.every((arg, i) => (i % 2 === 0 ? arg === VERIFY_FLAG : arg !== ''));
    if ((mode !== '--board' && mode !== '--local') || !path || !flagsOk) {
        return {
            code: 2,
            stdout: '',
            stderr: `usage: extract.mjs --board <investigate.json> | --local <session.jsonl> [${VERIFY_FLAG} <regex>]...\n`,
        };
    }
    try {
        const verifyCommands = rest.filter((_, i) => i % 2 === 1).map((pattern) => new RegExp(pattern));
        const raw = readFileSync(path, 'utf8');
        const doc = mode === '--board' ? extractBoard(JSON.parse(raw)) : extractLocal(raw.split('\n'), verifyCommands);
        return { code: 0, stdout: `${JSON.stringify(doc, null, 2)}\n`, stderr: '' };
    } catch (error) {
        return { code: 2, stdout: '', stderr: `extract.mjs: ${error.message}\n` };
    }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { code, stdout, stderr } = main(process.argv.slice(2));
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = code;
}
