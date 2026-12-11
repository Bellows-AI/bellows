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

/** Gaps between a run's finishedAt and the next run's createdAt: time the task sat until a person started it again. */
function runGapMs(doc) {
    const gaps = doc.runs.slice(1).map((run, i) => {
        const { finishedAt } = doc.runs[i];
        if (!isKnown(finishedAt)) return unknown(`run ${doc.runs[i].id} has no finish time: ${finishedAt.reason}`);
        if (!isKnown(run.createdAt)) return unknown(`run ${run.id} has no creation time: ${run.createdAt.reason}`);
        return known(Math.max(0, Date.parse(run.createdAt.value) - Date.parse(finishedAt.value)));
    });
    return sumMeasured(gaps, 'a run has no recorded stamp');
}

/** From the last run's finishedAt until the pull request merged or closed. A PR still open has no end, so it is unmeasured. */
function prWaitMs(doc) {
    const last = doc.runs[doc.runs.length - 1];
    const { prState, mergedAt, closedAt } = doc.delivery;
    if (!last) return unknown('the task has no run');
    if (!isKnown(last.finishedAt)) return unknown(`the last run has no finish time: ${last.finishedAt.reason}`);
    if (!isKnown(prState)) return unknown(`the pull request state is unmeasured: ${prState.reason}`);
    let end = null;
    if (prState.value === DELIVERY_MERGED) end = mergedAt;
    else if (prState.value === DELIVERY_CLOSED) end = closedAt ?? unknown('the evidence carries no close time for the closed pull request');
    else return unknown('the pull request is still open, so its wait has no end');
    if (!isKnown(end)) return unknown(end.reason);
    return known(Math.max(0, Date.parse(end.value) - Date.parse(last.finishedAt.value)));
}

export function time(doc) {
    const { cost } = doc;
    const bound = isKnown(cost.gateMsLowerBound) ? cost.gateMsLowerBound.value.ms : null;
    const gateMs = isKnown(cost.gateMs) ? cost.gateMs : unknown(cost.gateMs.reason, bound === null ? {} : { lowerBoundMs: bound });
    const questionWaitMs = sumMeasured(doc.questions.map((q) => q.waitMs), 'a question has no recorded wait');
    const humanWaitParts = { questionWaitMs, runGapMs: runGapMs(doc), prWaitMs: prWaitMs(doc) };
    const humanWaitMs = sumMeasured(Object.values(humanWaitParts), 'a human wait part is unmeasured');
    // Setup and gate time are the system's whatever else waited, so they bound system time from below.
    const lowerBoundMs = (isKnown(cost.setupMs) ? cost.setupMs.value : 0) + (isKnown(gateMs) ? gateMs.value : (gateMs.lowerBoundMs ?? 0));
    let systemMs;
    if (!isKnown(cost.wallClockMs)) systemMs = unknown(cost.wallClockMs.reason, { lowerBoundMs });
    else if (!isKnown(humanWaitMs)) {
        systemMs = unknown(humanWaitMs.reason, { lowerBoundMs, upperBoundMs: Math.max(0, cost.wallClockMs.value - humanWaitMs.lowerBoundMs) });
    } else systemMs = known(Math.max(0, cost.wallClockMs.value - humanWaitMs.value));
    const diff = (a, b, reason) => {
        const bad = firstUnknown([a, b]);
        return bad ? unknown(bad.reason ?? reason) : known(Math.max(0, a.value - b.value));
    };
    const agentAndSetupMs = diff(cost.wallClockMs, gateMs, 'gate time or wall clock is unmeasured');
    const agentMs =
        isKnown(agentAndSetupMs) && isKnown(cost.setupMs)
            ? known(Math.max(0, agentAndSetupMs.value - cost.setupMs.value))
            : unknown(isKnown(agentAndSetupMs) ? cost.setupMs.reason : agentAndSetupMs.reason);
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
        humanWaitMs,
        systemMs,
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

export function cost(doc, prices = PRICES) {
    const { rates } = prices;
    const modelUsd = doc.cost.usd === undefined ? unknown('the evidence carries no dollar cost') : isKnown(doc.cost.usd) ? known(doc.cost.usd.value) : unknown(doc.cost.usd.reason);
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
