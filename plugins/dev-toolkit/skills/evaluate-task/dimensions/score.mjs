#!/usr/bin/env node
// Score one evidence document (../evidence/schema.v1.json) on five independent dimensions.
//
//   node score.mjs <evidence.json> [judgments.json]
//
// Prints { specVersion, source, dimensions, v1 }: a vector of five, never a total. Deterministic
// sub-measures are computed; semantic ones are { state: 'needs_judge', protocol } for a model judge
// (spec.v2.json#/protocols); a judge's answers go in as the optional second argument (judgments.json:
// { outcome: { acceptanceMet }, discipline: { verificationQuality, scopeAdherence, testFirst, override } })
// and turn the outcome and discipline bands from needs_judge into measured. An input the evidence marks unmeasured leaves the sub-measure
// unmeasured, never 0. No clock, no network, stable order. Exit 0 printed, 2 usage or unreadable input.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SPEC = JSON.parse(readFileSync(new URL('spec.v2.json', import.meta.url), 'utf8'));
const MEASURED = 'measured';
const UNMEASURED = 'unmeasured';
const NEEDS_JUDGE = 'needs_judge';
const ENDED_BAD = new Set(['failed', 'dead', 'stopped']);
const CLASS_GATE = 'gate';
const CLASS_INFRA = 'infrastructure';
const CLASS_UNMEASURED = 'unmeasured';
const B2_STATUS = new Set(['failed', 'stopped']);
const ACTOR_AUTOMATION = new Set(['automation', 'system']);
const ACTOR_HUMAN = 'human';
const GATE_NOT_RUN = new Set(['pending']);
const STOP_REASONS = ['finished', 'asked', 'gate_failed', 'stopped_by_person', 'infrastructure', 'unknown'];
const HUMAN_INPUT_EVENTS = new Set(['task_created', 'follow_up', 'retry', 'rerun', 'question_answered']);
const STRETCH_END_EVENTS = new Set(['question_asked', 'run_finished', 'turn_finished', 'stop', 'interruption']);
const GATE_FAILED = 'failed';
const GATE_PASSED = 'passed';
const TRACE_EDIT = 'edit';
const TRACE_TEST_RUN = 'test_run';
const FILE_DOC = 'doc';
const FILE_TEST = 'test';
const OUTCOME_FAILED = 'failed';
const OUTCOME_UNKNOWN = 'unknown';
const ACCEPTANCE = ['met', 'partly', 'not_met'];
const TEST_FIRST = ['yes', 'no', 'not-applicable'];
const DELIVERY_MERGED = 'merged';
const DELIVERY_CLOSED = 'closed';
const DELIVERY_PUBLISHED = 'published';
const B4_THRESHOLD_MS = SPEC.dimensions.efficiency.bandThresholdsMs[2];

const known = (value) => ({ state: MEASURED, value });
const unknown = (reason, extra = {}) => ({ state: UNMEASURED, reason, ...extra });
const judge = (name) => ({ state: NEEDS_JUDGE, protocol: `spec.v2.json#/protocols/${name}` });
const isKnown = (m) => m?.state === MEASURED;
const firstUnknown = (list) => list.find((m) => !isKnown(m));
/** The documented semantic sub-measures of a dimension, as needs_judge. */
const judged = (dimension) =>
    Object.fromEntries(
        Object.entries(SPEC.dimensions[dimension].subMeasures)
            .filter(([, s]) => s.kind !== 'deterministic')
            .map(([name, s]) => [name, judge(s.protocol)])
    );
const dimension = (name, subMeasures, band) => ({ version: SPEC.dimensions[name].version, subMeasures, band });
const bandOf = (value) => ({ ...known(value), basis: 'deterministic' });
const judgeBand = () => judge('dimension-band');
const lowerBand = (value, thresholds) => 1 + thresholds.filter((t) => value > t).length;

/** Count items by a tri-state predicate (true, false, null = unknown); any unknown leaves the count unmeasured with its lower bound. */
function countBy(items, test, reason) {
    const results = items.map(test);
    const known_ = results.filter((r) => r !== null);
    const lower = known_.filter(Boolean).length;
    if (known_.length !== results.length) return unknown(reason, { lowerBound: lower });
    return known(lower);
}

const isBand = (v) => Number.isInteger(v) && v >= 1 && v <= 4;

/** The outcome band from a judged acceptanceMet and the delivery state; the table is spec.v2.json#/dimensions/outcome/bandTable. Anything not merged or closed counts as open. */
export function outcomeBand(acceptance, delivery) {
    const row = SPEC.dimensions.outcome.bandTable[acceptance];
    if (!row) return undefined;
    if (delivery === DELIVERY_MERGED) return row.merged;
    return delivery === DELIVERY_CLOSED ? row.closed : row.open;
}

/** The discipline band the three judged sub-measures call for; undefined unless each is valid. */
export function suggestedDisciplineBand(verificationQuality, scopeAdherence, testFirst) {
    if (!isBand(verificationQuality) || !isBand(scopeAdherence) || !TEST_FIRST.includes(testFirst)) return undefined;
    const worst = Math.max(verificationQuality, scopeAdherence);
    const steps = verificationQuality - 1 + (scopeAdherence - 1) + Number(testFirst === 'no');
    if (worst >= 4) return 4;
    if (worst >= 3 || steps >= 2) return 3;
    return steps === 1 ? 2 : 1;
}

/** A judged sub-measure from a judgment: absent stays needs_judge, 'unmeasured' (or an invalid answer) is unmeasured. */
function judgedAnswer(answer, allowed, protocol) {
    if (answer === undefined) return judge(protocol);
    if (allowed(answer)) return { ...known(answer), basis: 'judge' };
    return unknown(answer === UNMEASURED ? 'the judge could not measure it' : `the judge answered ${JSON.stringify(answer)}, which the protocol does not allow`);
}

function outcome(doc, judgment = {}) {
    const { prState, prUrl } = doc.delivery;
    let deliveryState = unknown(prState.reason ?? 'no pull request state');
    if (isKnown(prState)) deliveryState = known(prState.value);
    else if (isKnown(prUrl)) deliveryState = unknown('a pull request exists but its state is not recorded', { published: true });
    const last = doc.runs[doc.runs.length - 1];
    const lastRunFailed =
        !last || last.status === 'unknown' ? unknown('the last run has no known status') : known(ENDED_BAD.has(last.status));
    let despite = firstUnknown([deliveryState, lastRunFailed]) ?? known(deliveryState.value === 'merged' && lastRunFailed.value);
    if (isKnown(deliveryState) && deliveryState.value !== 'merged') despite = known(false);
    const acceptanceMet = judgedAnswer(judgment.acceptanceMet, (a) => ACCEPTANCE.includes(a), 'acceptance-criteria');
    let band = unknown('delivery state is unmeasured');
    if (isKnown(deliveryState) && deliveryState.value === DELIVERY_PUBLISHED) band = unknown(deliveryState.reason);
    else if (isKnown(deliveryState)) {
        if (isKnown(acceptanceMet)) band = bandOf(outcomeBand(acceptanceMet.value, deliveryState.value));
        else if (acceptanceMet.state === NEEDS_JUDGE) band = judge('acceptance-criteria');
        else band = unknown(`acceptanceMet is unmeasured: ${acceptanceMet.reason}`);
    }
    return dimension('outcome', { deliveryState, lastRunFailed, deliveredDespiteFailedLastRun: despite, acceptanceMet }, band);
}

/** A run after the first is rework unless it recovers from infrastructure loss or retries a gate with no new commit. */
function classifyRuns(runs) {
    return runs.slice(1).map((run, i) => {
        const prev = runs[i];
        if (prev.failure.class === CLASS_INFRA) return { run, kind: 'infrastructure_recovery' };
        if (prev.failure.class === CLASS_GATE) {
            if (!isKnown(run.newCommit)) return { run, kind: 'unknown' };
            return { run, kind: run.newCommit.value ? 'rework' : 'gate_retry' };
        }
        return { run, kind: 'rework' };
    });
}

/** Interruptions per agent turn. No turn count, or none counted, leaves the rate unmeasured. */
function interruptRate(doc) {
    const turns = doc.cost.agentTurns;
    if (!isKnown(turns)) return unknown(turns.reason);
    if (turns.value === 0) return unknown('no agent turn was counted');
    const count = doc.interruptions.length;
    return known({ count, agentTurns: turns.value, perTurn: count / turns.value });
}

const stopReasons = (doc) => known(Object.fromEntries(STOP_REASONS.map((r) => [r, doc.runs.filter((run) => run.stopReason === r).length])));

/** The longest stretch from a human input to the next question, run end or human event. A question wait is not in it. */
function longestUnattendedMs(doc) {
    const isInput = (e) => e.actor === ACTOR_HUMAN && HUMAN_INPUT_EVENTS.has(e.type);
    const starts = doc.events.filter(isInput);
    if (starts.length === 0) return unknown('the evidence records no human input');
    if (starts.some((e) => e.at === null)) return unknown('a human input has no timestamp');
    // Only the agent's own ends close a stretch: a turn, a run, a question, an interrupt. The next human
    // input is not one, since the time before it may be the person's, not the agent's.
    const ends = [
        ...doc.events.filter((e) => e.at !== null && STRETCH_END_EVENTS.has(e.type)).map((e) => Date.parse(e.at)),
        ...doc.runs.filter((r) => isKnown(r.finishedAt)).map((r) => Date.parse(r.finishedAt.value)),
    ];
    const inputs = starts.map((e) => Date.parse(e.at));
    // Work resumes where an interruption ends; a resume the evidence does not record starts nothing.
    const recovered = (i) => isKnown(i.resumedAt) && Date.parse(i.resumedAt.value) >= Date.parse(i.at);
    const resumes = doc.interruptions.filter(recovered).map((i) => Date.parse(i.resumedAt.value));
    let longest = 0;
    const stretches = [...inputs.map((from) => ({ from, after: (end) => end > from })), ...resumes.map((from) => ({ from, after: (end) => end >= from }))];
    for (const { from, after } of stretches) {
        const later = ends.filter(after);
        if (later.length === 0) return unknown('no event or run finish ends the stretch after a human input');
        const end = Math.min(...later);
        if (inputs.some((input) => input > from && input < end)) {
            return unknown('a human input follows with no recorded end of the agent turn before it');
        }
        longest = Math.max(longest, end - from);
    }
    // Work after an interruption whose resume is not recorded cannot be placed: the answer is a lower bound.
    const lost = doc.interruptions.some((i) => !recovered(i) && ends.some((end) => end > Date.parse(i.at)));
    if (lost) return unknown('an interruption has no recorded resume, so the work after it cannot be placed', { lowerBoundMs: longest });
    return known(longest);
}

function autonomy(doc) {
    const classified = classifyRuns(doc.runs);
    const unclassified = classified.filter((c) => c.kind === 'unknown');
    const rework = classified.filter((c) => c.kind === 'rework');
    const byHuman = rework.filter((c) => c.run.actor === ACTOR_HUMAN).length;
    const unattributed = rework.filter((c) => !ACTOR_AUTOMATION.has(c.run.actor) && c.run.actor !== ACTOR_HUMAN).length;
    const reworkRuns = unclassified.length
        ? unknown('a run after a gate failure has no recorded commit, so it cannot be told from a gate retry', {
              lowerBound: rework.length,
          })
        : known({ count: rework.length, byHuman, unattributed });
    const kindCount = (kind) => (unclassified.length ? unknown('a run after a gate failure has no recorded commit') : known(classified.filter((c) => c.kind === kind).length));
    let band = unknown(reworkRuns.reason ?? 'rework is unmeasured');
    if (isKnown(reworkRuns)) band = bandOf(lowerBand(reworkRuns.value.count, [0, 1, 3]));
    return dimension(
        'autonomy',
        {
            reworkRuns,
            infrastructureRecoveries: kindCount('infrastructure_recovery'),
            gateRetriesWithoutCommit: kindCount('gate_retry'),
            clarifications: known(doc.questions.length),
            humanTouchMs: unknown('the evidence carries no human active time'),
            interruptRate: interruptRate(doc),
            stopReasons: stopReasons(doc),
            longestUnattendedMs: longestUnattendedMs(doc),
            ...judged('autonomy'),
        },
        band
    );
}

function sumMeasured(measures, reason) {
    const bad = firstUnknown(measures);
    if (bad) {
        const part = measures.filter(isKnown).reduce((t, m) => t + m.value, 0);
        return unknown(bad.reason ?? reason, { lowerBoundMs: part });
    }
    return known(measures.reduce((t, m) => t + m.value, 0));
}

function efficiency(doc) {
    const { cost } = doc;
    const bound = isKnown(cost.gateMsLowerBound) ? cost.gateMsLowerBound.value.ms : null;
    const gateMs = isKnown(cost.gateMs)
        ? cost.gateMs
        : unknown(cost.gateMs.reason, bound === null ? {} : { lowerBoundMs: bound });
    const diff = (a, b, reason) => {
        const bad = firstUnknown([a, b]);
        return bad ? unknown(bad.reason ?? reason) : known(Math.max(0, a.value - b.value));
    };
    const agentAndSetupMs = diff(cost.wallClockMs, gateMs, 'gate time or wall clock is unmeasured');
    const agentMs = isKnown(agentAndSetupMs) && isKnown(cost.setupMs)
        ? known(Math.max(0, agentAndSetupMs.value - cost.setupMs.value))
        : unknown(isKnown(agentAndSetupMs) ? cost.setupMs.reason : agentAndSetupMs.reason);
    const gateShare =
        isKnown(gateMs) && isKnown(cost.wallClockMs) && cost.wallClockMs.value > 0
            ? known(gateMs.value / cost.wallClockMs.value)
            : unknown(isKnown(gateMs) ? 'wall clock is unmeasured or zero' : gateMs.reason);
    const gates = isKnown(doc.gates) ? doc.gates.value : null;
    const gateTimeouts = gates
        ? countBy(gates.filter((g) => !g.reused && !GATE_NOT_RUN.has(g.status)), (g) => (isKnown(g.timedOut) ? g.timedOut.value : null), 'a gate has no recorded timeout fact')
        : unknown(doc.gates.reason);
    const waitingMs = sumMeasured(doc.questions.map((q) => q.waitMs), 'a question has no recorded wait');
    const waits = doc.questions.map((q) => q.waitMs).filter(isKnown);
    const longestWaitMs = known(waits.reduce((t, m) => Math.max(t, m.value), 0));
    const tokens = isKnown(cost.tokens)
        ? known({ ...cost.tokens.value, allTokens: Object.values(cost.tokens.value).reduce((t, n) => t + n, 0) })
        : unknown(cost.tokens.reason);
    const band = isKnown(agentAndSetupMs) ? bandOf(lowerBand(agentAndSetupMs.value, SPEC.dimensions.efficiency.bandThresholdsMs)) : unknown(agentAndSetupMs.reason);
    return dimension(
        'efficiency',
        {
            wallClockMs: cost.wallClockMs,
            gateMs,
            agentAndSetupMs,
            agentMs,
            gateShare,
            gateTimeouts,
            waitingMs,
            longestWaitMs,
            agentTurns: cost.agentTurns,
            tokens,
            costUsd: unknown('the evidence carries no dollar cost'),
            ...judged('efficiency'),
        },
        band
    );
}

const didRun = (g) => !g.reused && !GATE_NOT_RUN.has(g.status);

/** Gate attempts that ran, grouped by gate name in order of first appearance, or why there are none. */
function attemptsByGate(doc) {
    if (!isKnown(doc.gates)) return unknown(doc.gates.reason ?? 'no gate events');
    const ran = doc.gates.value.filter(didRun);
    if (ran.length === 0) return unknown('no gate ran');
    if (ran.some((g) => g.status !== GATE_FAILED && g.status !== GATE_PASSED)) {
        return unknown('a gate attempt neither passed nor failed');
    }
    const byName = new Map();
    for (const g of ran) byName.set(g.name, [...(byName.get(g.name) ?? []), g]);
    return known(byName);
}

/** Per gate that went red: ran attempts from its first red to its next green. Never-red gates are not listed. */
function recoveryAttempts(doc) {
    const attempts = attemptsByGate(doc);
    if (!isKnown(attempts)) return attempts;
    const out = {};
    for (const [name, list] of attempts.value) {
        const red = list.findIndex((g) => g.status === GATE_FAILED);
        if (red === -1) continue;
        const green = list.findIndex((g, i) => i > red && g.status === GATE_PASSED);
        out[name] = green === -1 ? { attempts: list.length - red, recovered: false } : { attempts: green - red + 1, recovered: true };
    }
    return known(out);
}

/** How a failed attempt failed: its exit code and failed test count. Null when either is unrecorded, since two such failures cannot be told apart. */
function failureSignature(g) {
    const parts = [g.exitCode, g.failedTests];
    return parts.every(isKnown) ? parts.map((m) => m.value).join('/') : null;
}

/** The longest run of one gate failing the same way in a row. A failure with no signature breaks the run and leaves the answer unmeasured. */
function repeatedFailureStreak(doc) {
    const attempts = attemptsByGate(doc);
    if (!isKnown(attempts)) return attempts;
    let best = { gate: null, length: 0 };
    let incomparable = false;
    for (const [name, list] of attempts.value) {
        let signature = null;
        let length = 0;
        for (const g of list) {
            const next = g.status === GATE_FAILED ? failureSignature(g) : null;
            if (g.status === GATE_FAILED && next === null) incomparable = true;
            length = next !== null && next === signature ? length + 1 : Number(next !== null);
            signature = next;
            if (length > best.length) best = { gate: name, length };
        }
    }
    return incomparable ? unknown('a failed gate attempt has no recorded exit code or failed test count to compare', { lowerBound: best.length }) : known(best);
}

/** A test or gate ran after the final code or test file edit. */
function testsRanAfterLastEdit(doc) {
    if (!isKnown(doc.trace)) return unknown(doc.trace.reason);
    const trace = doc.trace.value;
    const lastEdit = trace.findLastIndex((s) => s.kind === TRACE_EDIT && s.fileClass !== FILE_DOC);
    if (lastEdit === -1) return unknown('the session made no code edit');
    return known(trace.slice(lastEdit + 1).some((s) => s.kind === TRACE_TEST_RUN));
}

/** Test-file edits between a failing test run and the next test run: a hint, never a verdict. A run whose outcome is unknown could have failed, so an edit after it is a doubt, not a zero. */
function testFilesEditedAfterFailure(doc) {
    if (!isKnown(doc.trace)) return unknown(doc.trace.reason);
    let last = null;
    let confirmed = 0;
    let doubtful = 0;
    for (const s of doc.trace.value) {
        if (s.kind === TRACE_TEST_RUN) last = s.outcome;
        else if (s.kind === TRACE_EDIT && s.fileClass === FILE_TEST) {
            if (last === OUTCOME_FAILED) confirmed += 1;
            else if (last === OUTCOME_UNKNOWN) doubtful += 1;
        }
    }
    if (doubtful > 0) {
        return unknown('a test run before a test file edit has no recorded outcome', { lowerBound: confirmed });
    }
    return known(confirmed);
}

/** The band from the three judged sub-measures, or the judge's override of it (kept with its rationale, which the validator requires). */
function disciplineBand(subMeasures, override) {
    const parts = [subMeasures.verificationQuality, subMeasures.scopeAdherence, subMeasures.testFirst];
    const bad = parts.find((m) => m.state === UNMEASURED);
    if (bad) return unknown(`a judged sub-measure is unmeasured: ${bad.reason}`);
    if (!parts.every(isKnown)) return judgeBand();
    const suggestedBand = suggestedDisciplineBand(...parts.map((m) => m.value));
    if (override === undefined) return { ...bandOf(suggestedBand), suggestedBand };
    if (!isBand(override?.value)) return unknown(`the judge's override value ${JSON.stringify(override?.value ?? null)} is not a band 1-4`, { suggestedBand });
    if (typeof override.rationale !== 'string' || override.rationale.trim() === '') return unknown('the judge\'s override has no rationale', { suggestedBand });
    return { ...known(override.value), basis: 'judge', suggestedBand, rationale: override.rationale };
}

function discipline(doc, judgment = {}) {
    const none = (reason) => ({ gatesRan: unknown(reason), gatesFailed: unknown(reason), finalGatesGreen: unknown(reason) });
    let gateUse = none(doc.gates.reason ?? 'no gate events');
    if (isKnown(doc.gates)) {
        const ran = doc.gates.value.filter(didRun);
        const last = new Map();
        for (const g of ran) last.set(g.name, g);
        gateUse = {
            gatesRan: known(ran.length),
            gatesFailed: known(ran.filter((g) => g.status === 'failed').length),
            finalGatesGreen: ran.length ? known([...last.values()].every((g) => g.status === 'passed')) : unknown('no gate ran'),
        };
    }
    const signals = {
        recoveryAttempts: recoveryAttempts(doc),
        repeatedFailureStreak: repeatedFailureStreak(doc),
        testsRanAfterLastEdit: testsRanAfterLastEdit(doc),
        testFilesEditedAfterFailure: testFilesEditedAfterFailure(doc),
    };
    const semantic = {
        verificationQuality: judgedAnswer(judgment.verificationQuality, isBand, 'verification-quality'),
        scopeAdherence: judgedAnswer(judgment.scopeAdherence, isBand, 'scope-adherence'),
        testFirst: judgedAnswer(judgment.testFirst, (a) => TEST_FIRST.includes(a), 'test-first'),
    };
    const { verificationQuality, scopeAdherence, testFirst } = semantic;
    const rest = judged('discipline');
    return dimension(
        'discipline',
        { ...gateUse, ...signals, ...rest, verificationQuality, scopeAdherence, testFirst },
        disciplineBand(semantic, judgment.override)
    );
}

function inputReadiness() {
    return dimension('inputReadiness', { planningMs: unknown('the evidence carries no planning time'), ...judged('inputReadiness') }, judgeBand());
}

/** The v1 rubric counts, beside the vector so the baseline stays comparable. Never a score. */
function v1Counts(doc) {
    const runs = doc.runs;
    const b1 = known(runs.filter((r) => r.kind === 'follow_up').length);
    const b2 = countBy(
        runs,
        (r) => {
            if (r.status === 'unknown') return null;
            if (!B2_STATUS.has(r.status)) return false;
            return r.failure.class === CLASS_UNMEASURED ? null : r.failure.class !== CLASS_INFRA;
        },
        'a run has no known status or failure class'
    );
    const b3 = known(doc.questions.filter((q) => isKnown(q.answeredBy) && q.answeredBy.value === ACTOR_HUMAN).length);
    const b4 = doc.cost.wallClockMs;
    return { B1: b1, B2: b2, B3: b3, B4Ms: b4, B4Exceeded: isKnown(b4) ? known(b4.value > B4_THRESHOLD_MS) : unknown(b4.reason) };
}

export function score(doc, judgments = {}) {
    return {
        specVersion: SPEC.version,
        source: doc.source,
        dimensions: {
            outcome: outcome(doc, judgments.outcome),
            autonomy: autonomy(doc),
            efficiency: efficiency(doc),
            discipline: discipline(doc, judgments.discipline),
            inputReadiness: inputReadiness(),
        },
        v1: v1Counts(doc),
    };
}

/** The CLI as a function: argv after the script name in, exit code and output out. */
export function main(argv) {
    try {
        if (argv.length < 1 || argv.length > 2) throw new Error('usage: node score.mjs <evidence.json> [judgments.json]');
        const doc = JSON.parse(readFileSync(argv[0], 'utf8'));
        const judgments = argv[1] ? JSON.parse(readFileSync(argv[1], 'utf8')) : {};
        return { code: 0, stdout: `${JSON.stringify(score(doc, judgments), null, 4)}\n`, stderr: '' };
    } catch (e) {
        return { code: 2, stdout: '', stderr: `${e.message}\n` };
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const r = main(process.argv.slice(2));
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    process.exit(r.code);
}
