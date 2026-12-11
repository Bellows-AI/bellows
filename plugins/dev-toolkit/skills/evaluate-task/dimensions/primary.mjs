// The three primary measures of one evidence document (../evidence/schema.v1.json): was the goal met,
// how long did the system take, and what did it cost in dollars. Imported by score.mjs and validate.mjs.
// Deterministic: no clock, no network. An input the evidence marks unmeasured leaves the measure
// unmeasured with a reason, never 0.
import { readFileSync } from 'node:fs';

export const SPEC = JSON.parse(readFileSync(new URL('spec.v3.json', import.meta.url), 'utf8'));
export const PRICES = JSON.parse(readFileSync(new URL('../cost/prices.v1.json', import.meta.url), 'utf8'));
export const MEASURED = 'measured';
export const UNMEASURED = 'unmeasured';
export const NEEDS_JUDGE = 'needs_judge';
const ENDED_BAD = new Set(['failed', 'dead', 'stopped']);
const ACCEPTANCE = Object.keys(SPEC.primary.goalMet.table);
const ACTOR_HUMAN = 'human';
const ACTOR_AUTOMATION = new Set(['automation', 'system']);
const CLASS_INFRA = 'infrastructure';
const TOUCH_RUN_KINDS = new Set(['follow_up', 'retry', 'rerun']);
const EVENT_REVIEW_COMMENT = 'review_comment';
const DELIVERY_MERGED = 'merged';
const DELIVERY_CLOSED = 'closed';
const DELIVERY_PUBLISHED = 'published';
const MS_PER_MINUTE = 60000;
const MINUTES_PER_HOUR = 60;
const USD_DECIMALS = 1e6;

export const known = (value) => ({ state: MEASURED, value });
export const unknown = (reason, extra = {}) => ({ state: UNMEASURED, reason, ...extra });
export const judge = (name) => ({ state: NEEDS_JUDGE, protocol: `spec.v3.json#/protocols/${name}` });
export const isKnown = (m) => m?.state === MEASURED;
export const firstUnknown = (list) => list.find((m) => !isKnown(m));
const usd = (x) => Math.round(x * USD_DECIMALS) / USD_DECIMALS;

/** Count items by a tri-state predicate (true, false, null = unknown); any unknown leaves the count unmeasured with its lower bound. */
export function countBy(items, test, reason) {
    const results = items.map(test);
    const known_ = results.filter((r) => r !== null);
    const lower = known_.filter(Boolean).length;
    if (known_.length !== results.length) return unknown(reason, { lowerBound: lower });
    return known(lower);
}

/** The sum of measures in ms; any unmeasured one leaves it unmeasured, with the measured part as `lowerBoundMs`. */
export function sumMeasured(measures, reason) {
    const bad = firstUnknown(measures);
    if (bad) {
        const part = measures.filter(isKnown).reduce((t, m) => t + m.value, 0);
        return unknown(bad.reason ?? reason, { lowerBoundMs: part });
    }
    return known(measures.reduce((t, m) => t + m.value, 0));
}

/** A judged sub-measure from a judgment: absent stays needs_judge, 'unmeasured' (or an invalid answer) is unmeasured. */
export function judgedAnswer(answer, allowed, protocol) {
    if (answer === undefined) return judge(protocol);
    if (allowed(answer)) return { ...known(answer), basis: 'judge' };
    return unknown(answer === UNMEASURED ? 'the judge could not measure it' : `the judge answered ${JSON.stringify(answer)}, which the protocol does not allow`);
}

// ------------------------------------------------------------------------------------- goal met

/** The goal-met value from a judged acceptanceMet and the delivery state; the table is spec.v3.json#/primary/goalMet/table. Anything not merged or closed counts as open. */
export function goalMetValue(acceptance, delivery) {
    const row = SPEC.primary.goalMet.table[acceptance];
    if (!row) return undefined;
    if (delivery === DELIVERY_MERGED) return row.merged;
    return delivery === DELIVERY_CLOSED ? row.closed : row.open;
}

export function goalMet(doc, judgment = {}) {
    const { prState, prUrl } = doc.delivery;
    let deliveryState = unknown(prState.reason ?? 'no pull request state');
    if (isKnown(prState)) deliveryState = known(prState.value);
    else if (isKnown(prUrl)) deliveryState = unknown('a pull request exists but its state is not recorded', { published: true });
    const last = doc.runs[doc.runs.length - 1];
    const lastRunFailed =
        !last || last.status === 'unknown' ? unknown('the last run has no known status') : known(ENDED_BAD.has(last.status));
    let despite = firstUnknown([deliveryState, lastRunFailed]) ?? known(deliveryState.value === DELIVERY_MERGED && lastRunFailed.value);
    if (isKnown(deliveryState) && deliveryState.value !== DELIVERY_MERGED) despite = known(false);
    const acceptanceMet = judgedAnswer(judgment.acceptanceMet, (a) => ACCEPTANCE.includes(a), 'acceptance-criteria');
    let result = unknown('delivery state is unmeasured');
    if (isKnown(deliveryState) && deliveryState.value === DELIVERY_PUBLISHED) result = unknown(deliveryState.reason);
    else if (isKnown(deliveryState)) {
        if (isKnown(acceptanceMet)) result = { ...known(goalMetValue(acceptanceMet.value, deliveryState.value)), basis: 'deterministic' };
        else if (acceptanceMet.state === NEEDS_JUDGE) result = judge('acceptance-criteria');
        else result = unknown(`acceptanceMet is unmeasured: ${acceptanceMet.reason}`);
    }
    return { version: SPEC.primary.goalMet.version, ...result, subMeasures: { deliveryState, lastRunFailed, deliveredDespiteFailedLastRun: despite, acceptanceMet } };
}

// ----------------------------------------------------------------------------------------- time

const stamp = (m) => Date.parse(m.value);

/** Gaps between a run's finishedAt and the next run's createdAt: time the task sat until a person started it again. A run created before the previous one finished is a defect in the evidence, not a 0. */
function runGapMs(doc) {
    const gaps = doc.runs.slice(1).map((run, i) => {
        const prev = doc.runs[i];
        if (!isKnown(prev.finishedAt)) return unknown(`run ${prev.id} has no finish time: ${prev.finishedAt.reason}`);
        if (!isKnown(run.createdAt)) return unknown(`run ${run.id} has no creation time: ${run.createdAt.reason}`);
        const gap = stamp(run.createdAt) - stamp(prev.finishedAt);
        return gap < 0 ? unknown(`run ${run.id} was created before run ${prev.id} finished`) : known(gap);
    });
    return sumMeasured(gaps, 'a run has no recorded stamp');
}

/** Where the pull request's life ends: its merge or close time. A PR still open has no end (`open`); any other gap in the evidence says why in `reason`. */
function prEnd(doc) {
    const { prState, mergedAt, closedAt } = doc.delivery;
    if (!isKnown(prState)) return { end: null, open: false, reason: `the pull request state is unmeasured: ${prState.reason}` };
    if (prState.value === DELIVERY_MERGED) return isKnown(mergedAt) ? { end: mergedAt.value } : { end: null, open: false, reason: mergedAt.reason };
    if (prState.value === DELIVERY_CLOSED) {
        return isKnown(closedAt) ? { end: closedAt.value } : { end: null, open: false, reason: 'the evidence carries no close time for the closed pull request' };
    }
    return { end: null, open: true, reason: 'the pull request is still open, so its wait has no end' };
}

/** From the last run's finishedAt until the pull request merged or closed. Ending before the last run finished is a defect in the evidence, not a 0. */
function prWaitMs(doc) {
    const last = doc.runs[doc.runs.length - 1];
    if (!last) return unknown('the task has no run');
    if (!isKnown(last.finishedAt)) return unknown(`the last run has no finish time: ${last.finishedAt.reason}`);
    const { end, reason } = prEnd(doc);
    if (end === null) return unknown(reason);
    const wait = Date.parse(end) - stamp(last.finishedAt);
    return wait < 0 ? unknown('the pull request ended before the last run finished') : known(wait);
}

/** From the first run's creation to the pull request's end, or to the last run's finish when the PR has no end. */
function elapsedMs(doc) {
    const first = doc.runs[0];
    const last = doc.runs[doc.runs.length - 1];
    if (!first) return unknown('the task has no run');
    if (!isKnown(first.createdAt)) return unknown(`the first run has no creation time: ${first.createdAt.reason}`);
    if (!isKnown(last.finishedAt)) return unknown(`the last run has no finish time: ${last.finishedAt.reason}`);
    const { end } = prEnd(doc);
    const finish = stamp(last.finishedAt);
    const to = end !== null && Date.parse(end) >= finish ? Date.parse(end) : finish;
    const elapsed = to - stamp(first.createdAt);
    return elapsed < 0 ? unknown('the last run finished before the first run was created') : known(elapsed);
}

/** A difference of two measured durations; a negative one is a defect in the evidence, so it is unmeasured with the reason, never clamped to 0. */
const diffMs = (a, b, reason) => {
    const bad = firstUnknown([a, b]);
    if (bad) return unknown(bad.reason ?? reason);
    return a.value < b.value ? unknown(`${reason}: ${b.value} ms exceeds ${a.value} ms`) : known(a.value - b.value);
};

export function time(doc) {
    const { cost } = doc;
    const bound = isKnown(cost.gateMsLowerBound) ? cost.gateMsLowerBound.value.ms : null;
    const gateMs = isKnown(cost.gateMs) ? cost.gateMs : unknown(cost.gateMs.reason, bound === null ? {} : { lowerBoundMs: bound });
    const questionWaitMs = sumMeasured(doc.questions.map((q) => q.waitMs), 'a question has no recorded wait');
    const humanWaitParts = { questionWaitMs, runGapMs: runGapMs(doc), prWaitMs: prWaitMs(doc) };
    const humanWaitMs = sumMeasured(Object.values(humanWaitParts), 'a human wait part is unmeasured');
    // The banked wall clock is the runs' active time only: it pauses while a question waits, and holds neither the
    // gaps between runs nor the pull request's wait. So system time is the clock itself and nothing is subtracted.
    const systemMs = cost.wallClockMs;
    const elapsed = elapsedMs(doc);
    // A pull request still open adds nothing to an elapsed time that stops at the last run.
    const prInWindow = prEnd(doc).open ? known(0) : humanWaitParts.prWaitMs;
    const inWindow = sumMeasured([questionWaitMs, humanWaitParts.runGapMs, prInWindow], 'a human wait part is unmeasured');
    let otherMs;
    if (!isKnown(elapsed)) otherMs = unknown(elapsed.reason);
    else if (!isKnown(systemMs)) otherMs = unknown(systemMs.reason);
    else if (!isKnown(inWindow)) otherMs = unknown(inWindow.reason);
    else {
        otherMs = diffMs(elapsed, known(systemMs.value + inWindow.value), 'systemMs plus human wait exceed elapsedMs');
    }
    const agentAndSetupMs = diffMs(cost.wallClockMs, gateMs, 'gate time exceeds wall clock');
    const agentMs = isKnown(cost.setupMs) ? diffMs(agentAndSetupMs, cost.setupMs, 'setup time exceeds the agent and setup time') : unknown(isKnown(agentAndSetupMs) ? cost.setupMs?.reason : agentAndSetupMs.reason);
    const gateShare =
        isKnown(gateMs) && isKnown(cost.wallClockMs) && cost.wallClockMs.value > 0
            ? known(gateMs.value / cost.wallClockMs.value)
            : unknown(isKnown(gateMs) ? 'wall clock is unmeasured or zero' : gateMs.reason);
    const gates = isKnown(doc.gates) ? doc.gates.value : null;
    const gateTimeouts = gates
        ? countBy(gates.filter((g) => !g.reused && g.status !== 'pending'), (g) => (isKnown(g.timedOut) ? g.timedOut.value : null), 'a gate has no recorded timeout fact')
        : unknown(doc.gates.reason);
    const waits = doc.questions.map((q) => q.waitMs).filter(isKnown);
    const tokens = isKnown(cost.tokens)
        ? known({ ...cost.tokens.value, allTokens: Object.values(cost.tokens.value).reduce((t, n) => t + n, 0) })
        : unknown(cost.tokens.reason);
    return {
        version: SPEC.primary.time.version,
        wallClockMs: cost.wallClockMs,
        elapsedMs: elapsed,
        humanWaitMs,
        systemMs,
        otherMs,
        humanWaitParts,
        breakdown: {
            setupMs: cost.setupMs,
            gateMs,
            agentAndSetupMs,
            agentMs,
            gateShare,
            gateTimeouts,
            longestWaitMs: known(waits.reduce((t, m) => Math.max(t, m.value), 0)),
            agentTurns: cost.agentTurns,
            tokens,
        },
        subMeasures: { waitAvoidable: judge('wait-avoidable') },
    };
}

// ----------------------------------------------------------------------------------------- cost

/** Human touches counted from the evidence, each kind raw; an actor the evidence does not record leaves that kind unmeasured with a lower bound. */
function touches(doc) {
    const actorTest = (actor) => (actor === ACTOR_HUMAN ? true : ACTOR_AUTOMATION.has(actor) ? false : null);
    const answeredQuestions = countBy(
        doc.questions,
        (q) => (isKnown(q.answeredAt) && isKnown(q.answeredBy) ? actorTest(q.answeredBy.value) : null),
        'a question has no recorded answerer or answer time'
    );
    const followUpRuns = countBy(
        doc.runs.slice(1).map((run, i) => ({ run, prev: doc.runs[i] })),
        ({ run, prev }) => (!TOUCH_RUN_KINDS.has(run.kind) || prev.failure.class === CLASS_INFRA ? false : actorTest(run.actor)),
        'a follow-up or retry run has no recorded actor'
    );
    const reviewComments = countBy(
        doc.events.filter((e) => e.type === EVENT_REVIEW_COMMENT),
        (e) => actorTest(e.actor),
        'a review comment has no recorded actor'
    );
    const { prState, mergedBy } = doc.delivery;
    let humanMerge = unknown(`the pull request state is unmeasured: ${prState.reason}`, { lowerBound: 0 });
    if (isKnown(prState) && prState.value !== DELIVERY_MERGED) humanMerge = known(0);
    else if (isKnown(prState)) humanMerge = isKnown(mergedBy) ? known(Number(mergedBy.value === ACTOR_HUMAN)) : unknown(mergedBy.reason, { lowerBound: 0 });
    return { answeredQuestions, followUpRuns, reviewComments, humanMerge };
}

/** The dollars a run reports. A reported 0 after real work is not a measurement, so it counts only for a run that had no agent turns. */
function reportedUsd(run) {
    const reported = run.costUsd;
    if (!isKnown(reported)) return unknown(reported?.reason ?? 'the run reports no dollar cost');
    if (reported.value === 0 && !(isKnown(run.agentTurns) && run.agentTurns.value === 0)) {
        return unknown('the run reports 0 dollars though it did work, which is not a measurement');
    }
    return reported;
}

/** Model dollars: the runs' own reported dollars when every run has them (basis reported), else tokens times prices (basis priced), else unmeasured. */
function modelCost(doc) {
    const runs = doc.runs.map(reportedUsd);
    if (runs.length > 0 && runs.every(isKnown)) return { ...known(usd(runs.reduce((t, r) => t + r.value, 0))), basis: 'reported' };
    const priced = doc.cost.usd === undefined ? unknown('the evidence carries no dollar cost') : doc.cost.usd;
    if (isKnown(priced)) return { ...known(priced.value), basis: 'priced' };
    return unknown(`no run reports dollars (${firstUnknown(runs)?.reason ?? 'the task has no run'}); priced tokens: ${priced.reason}`);
}

export function cost(doc, prices = PRICES) {
    const { rates } = prices;
    const modelUsd = modelCost(doc);
    const wall = doc.cost.wallClockMs;
    const computeUsd = isKnown(wall) ? known(usd((wall.value / MS_PER_MINUTE) * rates.computePerMinuteUsd)) : unknown(wall.reason);
    const touch = touches(doc);
    const kinds = Object.values(touch);
    const perTouchUsd = (rates.minutesPerTouch * rates.humanHourlyUsd) / MINUTES_PER_HOUR;
    const humanUsd = firstUnknown(kinds)
        ? unknown(firstUnknown(kinds).reason, { lowerBoundUsd: usd(kinds.reduce((t, k) => t + (isKnown(k) ? k.value : (k.lowerBound ?? 0)), 0) * perTouchUsd) })
        : known(usd(kinds.reduce((t, k) => t + k.value, 0) * perTouchUsd));
    const parts = { modelUsd, computeUsd, humanUsd };
    const missing = Object.entries(parts).filter(([, m]) => !isKnown(m));
    const measuredParts = Object.fromEntries(Object.entries(parts).filter(([, m]) => isKnown(m)).map(([k, m]) => [k, m.value]));
    const totalUsd =
        missing.length === 0
            ? known(usd(Object.values(measuredParts).reduce((t, v) => t + v, 0)))
            : unknown(`${missing.map(([k]) => k).join(', ')} unmeasured: ${missing[0][1].reason}`, {
                  measuredParts,
                  lowerBoundUsd: usd(Object.values(measuredParts).reduce((t, v) => t + v, 0) + (humanUsd.lowerBoundUsd ?? 0)),
              });
    return {
        version: SPEC.primary.cost.version,
        modelUsd,
        computeUsd,
        humanUsd,
        totalUsd,
        touches: touch,
        rates,
        priceTable: { version: prices.version, date: prices.date },
    };
}
