#!/usr/bin/env node
// Cohort report over v1 evidence documents. Deterministic: no clock, no network, stable order.
// Usage: node report.mjs <evidence-dir> [--manifest f] [--defects f] [--format md|json] [--min-n N] [--by executor|model|skill-version]
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cost, goalMet, time } from '../dimensions/primary.mjs';

const DEFS = JSON.parse(readFileSync(new URL('./metrics.v1.json', import.meta.url), 'utf8'));
const PRICES = JSON.parse(readFileSync(new URL('../cost/prices.v1.json', import.meta.url), 'utf8'));
const DAY = 86400000;
const UNKNOWN = 'unknown';
const VARIANT_KEYS = { executor: 'executor', model: 'model', 'skill-version': 'skillVersion' };
const OVERALL = 'overall';
const STRATUM_UNASSIGNED = 'unassigned';
const GOAL_MET = 'met';
const GOAL_VALUES = ['met', 'partly', 'not_met'];
const P90 = 0.9;
const STRATUM_DEFAULTS = { complexity: 'unassigned', humanTime: 'unassigned', executor: 'unassigned', kind: 'code' };
const HUMAN_EVENTS = new Set(['stop', 'review_comment']);
const REQUIRED = ['task', 'delivery', 'runs', 'events', 'questions', 'cost'];

const r4 = (x) => Math.round(x * 10000) / 10000;
const sortedObject = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const bump = (o, k) => {
    o[k] = (o[k] ?? 0) + 1;
};
const measured = (f) => (f && f.state === 'measured' ? f.value : null);

export const wilson = (k, n, z = DEFS.defaults.wilsonZ) => {
    if (n === 0) return null;
    const p = k / n;
    const d = 1 + (z * z) / n;
    const c = (p + (z * z) / (2 * n)) / d;
    const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
    return [r4(Math.max(0, c - h)), r4(Math.min(1, c + h))];
};

export const mulberry32 = (seed) => {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

/** Percentile bootstrap of `stat` over `values`; `stat` may return null (the draw is dropped). */
export const bootstrap = (values, stat, { seed, resamples, level }) => {
    const rand = mulberry32(seed);
    const draws = [];
    for (let i = 0; i < resamples; i++) {
        const sample = values.map(() => values[Math.floor(rand() * values.length)]);
        const s = stat(sample);
        if (s !== null && Number.isFinite(s)) draws.push(s);
    }
    if (draws.length === 0) return null;
    draws.sort((a, b) => a - b);
    const alpha = (1 - level) / 2;
    const lo = draws[Math.floor(alpha * draws.length)];
    const hi = draws[Math.min(draws.length - 1, Math.ceil((1 - alpha) * draws.length) - 1)];
    return [r4(lo), r4(hi)];
};

const mean = (v) => (v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length);
const median = (v) => {
    if (v.length === 0) return null;
    const s = [...v].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const loadDocs = (dir) =>
    readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((file) => {
            try {
                return { file, doc: JSON.parse(readFileSync(join(dir, file), 'utf8')) };
            } catch {
                return { file, doc: null };
            }
        });

const valid = (doc) =>
    doc !== null && typeof doc === 'object' && doc.schemaVersion === 1 && REQUIRED.every((k) => k in doc);

/** A primary measure of the document, or null when it cannot be computed from it: null is unmeasured, never a value. */
const attempt = (read) => {
    try {
        return read();
    } catch {
        return null;
    }
};

/** One task's facts. Each is true, false or null (unmeasured); counts carry how many are unknown. `acceptanceMet` is the judged answer the manifest carries. */
export const analyse = (doc, acceptanceMet = undefined) => {
    const goal = attempt(() => goalMet(doc, { acceptanceMet }));
    const systemMs = attempt(() => measured(time(doc).systemMs));
    const totalUsd = attempt(() => measured(cost(doc).totalUsd));
    const state = measured(doc.delivery.prState);
    const delivered = state === null ? null : state === 'merged';
    const runs = [...doc.runs].sort((a, b) => a.index - b.index);
    let corrections = 0;
    let unknownCorrections = 0;
    let definite = false;
    let possible = false;
    runs.forEach((run, i) => {
        const afterInfra = i > 0 && runs[i - 1].failure.class === 'infrastructure';
        if (run.kind === 'follow_up' || (run.kind === 'rerun' && !afterInfra)) corrections++;
        else if (run.kind === 'retry' && !afterInfra) {
            const commit = measured(run.newCommit);
            if (commit === true) corrections++;
            else if (commit === null) unknownCorrections++;
        }
        if (run.kind !== 'first') {
            if (run.actor === 'human') definite = true;
            else if (run.actor === 'unknown') possible = true;
        }
    });
    for (const q of doc.questions) {
        const by = measured(q.answeredBy);
        if (by === 'human') definite = true;
        else if (by === null || by === 'unknown') possible = true;
    }
    for (const e of doc.events) {
        if (!HUMAN_EVENTS.has(e.type)) continue;
        if (e.actor === 'human') definite = true;
        else if (e.actor === 'unknown') possible = true;
    }
    const correctionsKnown = corrections > 0 || unknownCorrections === 0;
    const tokens = measured(doc.cost.tokens);
    return {
        delivered,
        corrections: correctionsKnown ? corrections : null,
        autonomous: delivered === null ? null : !delivered ? false : definite ? false : possible ? null : true,
        wallClockMs: measured(doc.cost.wallClockMs),
        tokens: tokens === null ? null : tokens.input + tokens.output + tokens.cacheRead + tokens.cacheCreation,
        mergedAt: measured(doc.delivery.mergedAt),
        goal: goal === null ? 'unmeasured' : goal.state === 'measured' ? goal.value : goal.state,
        systemMs,
        totalUsd,
        variant: Object.fromEntries(Object.values(VARIANT_KEYS).map((k) => [k, measured(doc.variant?.[k]) ?? UNKNOWN])),
    };
};

const status = (n, unmeasured, minN) => (n === 0 ? (unmeasured > 0 ? 'unmeasured' : 'no_data') : n < minN ? 'n_below_min' : 'ok');

const rate = (facts, numerator, minN) => {
    const known = facts.filter((f) => f.v !== null);
    const k = known.filter((f) => f.v).length;
    const s = status(known.length, facts.length - known.length, minN);
    const ok = s === 'ok';
    return {
        status: s,
        n: known.length,
        unmeasured: facts.length - known.length,
        numerator: k,
        value: ok ? r4(k / known.length) : null,
        interval: ok ? wilson(k, known.length) : null,
        ...numerator,
    };
};

const meanMedian = (values, unmeasured, minN, boot) => {
    const s = status(values.length, unmeasured, minN);
    const ok = s === 'ok';
    return {
        status: s,
        n: values.length,
        unmeasured,
        mean: ok ? r4(mean(values)) : null,
        meanInterval: ok ? bootstrap(values, mean, boot) : null,
        median: ok ? r4(median(values)) : null,
        medianInterval: ok ? bootstrap(values, median, boot) : null,
    };
};

const ratio = (pairs, unmeasured, minN, boot) => {
    const delivered = pairs.filter((p) => p.delivered).length;
    let s = status(pairs.length, unmeasured, minN);
    if (s === 'ok' && delivered === 0) s = 'no_delivered';
    const ok = s === 'ok';
    const stat = (v) => {
        const d = v.filter((p) => p.delivered).length;
        return d === 0 ? null : v.reduce((a, p) => a + p.cost, 0) / d;
    };
    return {
        status: s,
        n: pairs.length,
        unmeasured,
        delivered,
        value: ok ? r4(stat(pairs)) : null,
        interval: ok ? bootstrap(pairs, stat, boot) : null,
    };
};

/** Measured cost over every delivery: a floor on cost per delivered task when some cost is unmeasured. */
const costFloor = (known, field) => {
    const delivered = known.filter((t) => t.facts.delivered).length;
    const measuredCost = known.filter((t) => t.facts[field] !== null);
    return delivered === 0 || measuredCost.length === 0 ? null : r4(measuredCost.reduce((a, t) => a + t.facts[field], 0) / delivered);
};

const unmeasuredMetric = (inScope, reason) => ({
    status: 'unmeasured',
    n: 0,
    unmeasured: inScope,
    value: null,
    interval: null,
    reason,
});

const windowDays = (window) => {
    if (!window?.from || !window?.to) return null;
    const days = Math.ceil((Date.parse(window.to) - Date.parse(window.from)) / DAY);
    return days > 0 ? days : null;
};

const escaped = (tasks, defects, minN) => {
    const delivered = tasks.filter((t) => t.facts.delivered);
    const horizon = Date.parse(defects.observedThrough) - defects.observationDays * DAY;
    const eligible = delivered.filter((t) => t.facts.mergedAt !== null && Date.parse(t.facts.mergedAt) <= horizon);
    const hit = new Set(defects.defects.map((d) => d.fixesTask));
    const k = eligible.filter((t) => hit.has(t.key)).length;
    const s = status(eligible.length, delivered.length - eligible.length, minN);
    const ok = s === 'ok';
    return {
        status: s,
        n: eligible.length,
        unmeasured: delivered.length - eligible.length,
        numerator: k,
        value: ok ? r4(k / eligible.length) : null,
        interval: ok ? wilson(k, eligible.length) : null,
    };
};

const stratumMetrics = (tasks, ctx) => {
    const { minN, boot, window, defects, days } = ctx;
    const inScope = tasks.length;
    const delivery = tasks.map((t) => ({ v: t.facts.delivered }));
    const first = tasks.map((t) => ({
        v: t.facts.delivered === null ? null : !t.facts.delivered ? false : t.facts.corrections === null ? null : t.facts.corrections === 0,
    }));
    const deliveredTasks = tasks.filter((t) => t.facts.delivered);
    const reworkable = deliveredTasks.filter((t) => t.facts.corrections !== null);
    const costOf = (field) => {
        const known = tasks.filter((t) => t.facts.delivered !== null);
        const usable = known.filter((t) => t.facts[field] !== null);
        const pairs = usable.map((t) => ({ cost: t.facts[field], delivered: t.facts.delivered }));
        // Complete means every in-scope task, whatever its delivery, has the cost measured.
        if (tasks.every((t) => t.facts[field] !== null)) return ratio(pairs, inScope - usable.length, minN, boot);
        // A task with unmeasured cost may have cost anything: no value, only a labelled floor.
        return {
            status: 'unmeasured',
            n: usable.length,
            unmeasured: inScope - usable.length,
            delivered: pairs.filter((p) => p.delivered).length,
            value: null,
            interval: null,
            lowerBound: costFloor(known, field),
        };
    };
    const autonomous = tasks.map((t) => ({ v: t.facts.autonomous }));
    const measuredAuto = tasks.filter((t) => t.facts.autonomous !== null);
    let throughput;
    if (days === null) {
        throughput = unmeasuredMetric(inScope, 'the manifest has no window with from and to');
    } else {
        const perDay = new Array(days).fill(0);
        const from = Date.parse(window.from);
        for (const t of measuredAuto.filter((x) => x.facts.autonomous)) {
            perDay[Math.min(days - 1, Math.floor((Date.parse(t.windowAt) - from) / DAY))]++;
        }
        const count = perDay.reduce((a, b) => a + b, 0);
        const s = status(measuredAuto.length, inScope - measuredAuto.length, minN);
        throughput = {
            status: s,
            n: measuredAuto.length,
            unmeasured: inScope - measuredAuto.length,
            count,
            days,
            value: s === 'ok' ? r4(count / days) : null,
            interval: s === 'ok' ? bootstrap(perDay, mean, boot) : null,
        };
    }
    const noTouch = 'no document field carries human active time; a per-event human dwell or message-to-reply interval would fill it';
    const metrics = {
        delivery_rate: rate(delivery, {}, minN),
        first_pass_yield: rate(first, {}, minN),
        autonomous_delivery_rate: rate(autonomous, {}, minN),
        human_touch_time: unmeasuredMetric(inScope, noTouch),
        cost_per_delivered_wall_clock_ms: costOf('wallClockMs'),
        cost_per_delivered_tokens: costOf('tokens'),
        rework: meanMedian(
            reworkable.map((t) => t.facts.corrections),
            tasks.filter((t) => t.facts.delivered === null).length + deliveredTasks.length - reworkable.length,
            minN,
            boot
        ),
        escaped_defects: defects
            ? escaped(tasks, defects, minN)
            : unmeasuredMetric(inScope, 'no defects file linking a later fix to a delivered task'),
        autonomous_throughput: throughput,
        delivered_per_engineering_hour: unmeasuredMetric(inScope, 'needs human_touch_time, which is unmeasured'),
    };
    return metrics;
};

/** Per human-time bucket, the autonomous delivery rate; the horizon is the largest bucket at 50% or more. */
const autonomyHorizon = (tasks, minN) => {
    const buckets = DEFS.humanTimeBuckets.map((bucket) => {
        const inBucket = tasks.filter((t) => t.bucket === bucket);
        const known = inBucket.filter((t) => t.facts.autonomous !== null);
        const k = known.filter((t) => t.facts.autonomous).length;
        const st = status(known.length, inBucket.length - known.length, minN);
        const ok = st === 'ok';
        return {
            bucket,
            status: st,
            n: known.length,
            unmeasured: inBucket.length - known.length,
            autonomous: k,
            rate: ok ? r4(k / known.length) : null,
            interval: ok ? wilson(k, known.length) : null,
        };
    });
    const unbucketed = tasks.filter((t) => t.bucket === null).length;
    const reaching = buckets.filter((b) => b.rate !== null && b.rate >= DEFS.defaults.horizonRate);
    const sized = buckets.some((b) => b.status === 'ok');
    const bucketed = buckets.some((b) => b.n + b.unmeasured > 0);
    let st = 'ok';
    if (!bucketed) st = 'unmeasured';
    else if (!sized) st = 'cohort_too_small';
    else if (reaching.length === 0) st = 'none_reach';
    return { status: st, horizon: reaching.length ? reaching[reaching.length - 1].bucket : null, minRate: DEFS.defaults.horizonRate, unbucketed, buckets };
};

const percentile = (values, p) => {
    const sorted = [...values].sort((x, y) => x - y);
    return sorted[Math.ceil(p * sorted.length) - 1];
};

/** Median and nearest-rank p90 of the measured values; an unmeasured one is left out and counted, never a 0. */
const spread = (values, unmeasured, minN) => {
    const st = status(values.length, unmeasured, minN);
    const ok = st === 'ok';
    return { status: st, n: values.length, unmeasured, median: ok ? r4(median(values)) : null, p90: ok ? r4(percentile(values, P90)) : null };
};

const known = (tasks, field) => tasks.map((t) => t.facts[field]).filter((v) => v !== null);

/** Goal-met counts and the rate over the tasks that have a value; needs_judge and unmeasured are left out and counted. */
const goalMetRow = (mine, minN) => {
    const counts = Object.fromEntries(GOAL_VALUES.map((g) => [g, mine.filter((t) => t.facts.goal === g).length]));
    const n = GOAL_VALUES.reduce((t, g) => t + counts[g], 0);
    const st = status(n, mine.length - n, minN);
    return { status: st, ...counts, n, unmeasured: mine.length - n, rate: st === 'ok' ? r4(counts[GOAL_MET] / n) : null };
};

/** The variant's point on the front: medians over its goal-met tasks that have both system time and total dollars. */
const frontPoint = (mine) => {
    const points = mine.filter((t) => t.facts.goal === GOAL_MET && t.facts.systemMs !== null && t.facts.totalUsd !== null);
    return {
        n: points.length,
        systemMsMedian: points.length ? r4(median(points.map((t) => t.facts.systemMs))) : null,
        totalUsdMedian: points.length ? r4(median(points.map((t) => t.facts.totalUsd))) : null,
    };
};

const dominates = (a, b) =>
    a.systemMsMedian <= b.systemMsMedian &&
    a.totalUsdMedian <= b.totalUsdMedian &&
    (a.systemMsMedian < b.systemMsMedian || a.totalUsdMedian < b.totalUsdMedian);

/** Goal-met rate, system time and dollars for each variant of one stratum; Pareto membership only, never a rank. */
const variantRows = (tasks, by, minN) => {
    const field = VARIANT_KEYS[by];
    const keys = [...new Set(tasks.map((t) => t.facts.variant[field]))].sort();
    const rows = keys.map((key) => {
        const mine = tasks.filter((t) => t.facts.variant[field] === key);
        const systemMs = known(mine, 'systemMs');
        const totalUsd = known(mine, 'totalUsd');
        return {
            key,
            n: mine.length,
            status: status(mine.length, 0, minN),
            goalMet: goalMetRow(mine, minN),
            systemMs: spread(systemMs, mine.length - systemMs.length, minN),
            totalUsd: spread(totalUsd, mine.length - totalUsd.length, minN),
            frontPoint: frontPoint(mine),
            pareto: null,
        };
    });
    const comparable = rows.filter((r) => r.frontPoint.n >= minN);
    for (const r of comparable) r.pareto = !comparable.some((o) => o !== r && dominates(o.frontPoint, r.frontPoint));
    return rows;
};

/** Variants are compared only within one complexity stratum, so each stratum has its own rows and front. */
const variantStrata = (tasks, by, minN) =>
    [...new Set(tasks.map((t) => t.complexity))]
        .sort()
        .map((key) => ({ key, rows: variantRows(tasks.filter((t) => t.complexity === key), by, minN) }));

export const buildReport = ({ docs, manifest = {}, defects = null, minN, by: variantBy = null }) => {
    const min = minN ?? manifest.minN ?? DEFS.defaults.minN;
    const boot = DEFS.defaults.bootstrap;
    const window = manifest.window ?? null;
    const by = window?.by === 'start' ? 'start' : 'finish';
    const strataKeys = manifest.strata ?? ['complexity'];
    const pin = manifest.rubricVersion ?? null;
    const meta = manifest.tasks ?? {};
    const c = { documents: docs.length, rejected: 0, duplicates: 0, outsideWindow: 0, unwindowed: 0, rubricExcluded: 0 };
    const schema = {};
    const rubric = {};
    const seen = new Set();
    const tasks = [];
    for (const { file, doc } of docs) {
        if (!valid(doc)) {
            c.rejected++;
            continue;
        }
        const key = doc.source?.id ?? basename(file, '.json');
        const m = meta[key] ?? {};
        bump(schema, String(doc.schemaVersion));
        bump(rubric, m.rubricVersion ?? 'unrecorded');
        if (seen.has(key)) {
            c.duplicates++;
            continue;
        }
        seen.add(key);
        const at = measured(by === 'start' ? doc.task.startedAt : doc.task.endedAt);
        if (window) {
            if (at === null) {
                c.unwindowed++;
                continue;
            }
            const t = Date.parse(at);
            if ((window.from && t < Date.parse(window.from)) || (window.to && t >= Date.parse(window.to))) {
                c.outsideWindow++;
                continue;
            }
        }
        if (pin !== null && m.rubricVersion !== pin) {
            c.rubricExcluded++;
            continue;
        }
        const kind = m.kind ?? STRATUM_DEFAULTS.kind;
        const reason = m.archived
            ? 'archived'
            : m.notDeliveredByDesign
              ? 'not_delivered_by_design'
              : DEFS.codeDeliveryExcludedKinds.includes(kind)
                ? `kind_${kind}`
                : null;
        const stratum = strataKeys.map((k) => (k === 'kind' ? kind : (m[k] ?? STRATUM_DEFAULTS[k] ?? 'unassigned'))).join(' / ');
        const bucket = DEFS.humanTimeBuckets.includes(m.humanTime) ? m.humanTime : null;
        const complexity = m.complexity ?? STRATUM_UNASSIGNED;
        tasks.push({ key, stratum, complexity, bucket, reason, windowAt: at, facts: analyse(doc, m.acceptanceMet) });
    }
    c.inCohort = tasks.length;
    c.excluded = sortedObject(tasks.reduce((o, t) => (t.reason ? (bump(o, t.reason), o) : o), {}));
    const scoped = tasks.filter((t) => t.reason === null);
    c.inScope = scoped.length;
    const ctx = { minN: min, boot, window, defects, days: windowDays(window) };
    const labels = [...new Set(tasks.map((t) => t.stratum))].sort();
    const rows = [OVERALL, ...labels].map((label) => {
        const all = label === OVERALL ? tasks : tasks.filter((t) => t.stratum === label);
        const inScope = all.filter((t) => t.reason === null);
        const excluded = sortedObject(all.reduce((o, t) => (t.reason ? (bump(o, t.reason), o) : o), {}));
        const metrics = stratumMetrics(inScope, ctx);
        if (label === OVERALL && defects) {
            const ids = new Set(inScope.filter((t) => t.facts.delivered).map((t) => t.key));
            metrics.escaped_defects.orphanDefects = defects.defects.filter((d) => !ids.has(d.fixesTask)).length;
        }
        return {
            key: label,
            smallN: inScope.length < min,
            cohort: { total: all.length, excluded, inScope: inScope.length },
            metrics,
        };
    });
    const priceSeen = {};
    for (const { doc } of docs) {
        const t = valid(doc) ? measured(doc.cost.usd) : null;
        if (doc && t !== null) bump(priceSeen, String(doc.cost.usd.priceTable?.version ?? UNKNOWN));
    }
    return {
        reportVersion: 1,
        metricsVersion: DEFS.metricsVersion,
        window: window ? { by, from: window.from ?? null, to: window.to ?? null } : null,
        strataKeys,
        minN: min,
        bootstrap: boot,
        versions: { schema: sortedObject(schema), rubric: sortedObject(rubric) },
        cohort: c,
        strata: rows,
        autonomyHorizon: autonomyHorizon(scoped, min),
        ...(variantBy === null
            ? {}
            : {
                  variants: {
                      by: variantBy,
                      priceTable: { version: PRICES.version, date: PRICES.date },
                      rates: PRICES.rates,
                      documentPriceTables: sortedObject(priceSeen),
                      strata: variantStrata(scoped, variantBy, min),
                  },
              }),
    };
};

const fmt = (x) => (x === null ? '–' : String(x));
const estimate = (id, m) => {
    if (m.value !== null && m.value !== undefined) return fmt(m.value);
    if (m.lowerBound !== undefined && m.lowerBound !== null) return `≥ ${m.lowerBound} (lower bound)`;
    if (m.mean !== undefined && m.mean !== null) return `mean ${m.mean}, median ${m.median}`;
    return '–';
};
const interval = (m) => {
    if (m.interval) return `[${m.interval[0]}, ${m.interval[1]}]`;
    if (m.meanInterval) return `mean [${m.meanInterval[0]}, ${m.meanInterval[1]}], median [${m.medianInterval[0]}, ${m.medianInterval[1]}]`;
    return '–';
};

export const renderMarkdown = (r) => {
    const out = [`# Cohort report`, ''];
    out.push(`Metrics v${r.metricsVersion}, report v${r.reportVersion}. Evidence schema versions: ${Object.entries(r.versions.schema).map(([k, v]) => `v${k} (${v})`).join(', ') || 'none'}. Rubric versions: ${Object.entries(r.versions.rubric).map(([k, v]) => `${k} (${v})`).join(', ') || 'none'}.`);
    out.push(r.window ? `Window: by ${r.window.by}, ${fmt(r.window.from)} to ${fmt(r.window.to)} (to exclusive).` : 'Window: none.');
    out.push(`Strata by ${r.strataKeys.join(' / ')}; minimum n ${r.minN}; bootstrap seed ${r.bootstrap.seed}, ${r.bootstrap.resamples} resamples, level ${r.bootstrap.level}.`, '');
    const c = r.cohort;
    out.push('## Cohort', '');
    out.push(`Documents ${c.documents}: rejected ${c.rejected}, duplicates ${c.duplicates}, outside window ${c.outsideWindow}, no window stamp ${c.unwindowed}, rubric mismatch ${c.rubricExcluded}, in cohort ${c.inCohort}, in scope ${c.inScope}.`);
    out.push(`Excluded from code-delivery metrics: ${Object.entries(c.excluded).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`, '');
    const h = r.autonomyHorizon;
    out.push('## Autonomy horizon', '');
    out.push(`Largest estimated human-time bucket whose autonomous delivery rate is at least ${h.minRate}: ${h.horizon ?? 'none'} (${h.status}). Tasks without a bucket: ${h.unbucketed}.`, '');
    out.push('| Bucket | n | Unmeasured | Autonomous | Rate | 95% interval | Status |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const b of h.buckets) {
        const note = b.status === 'n_below_min' ? `cohort too small (n below ${r.minN})` : b.status;
        out.push(`| ${b.bucket} | ${b.n} | ${b.unmeasured} | ${b.autonomous} | ${fmt(b.rate)} | ${b.interval ? `[${b.interval[0]}, ${b.interval[1]}]` : '–'} | ${note} |`);
    }
    out.push('');
    for (const s of r.strata) {
        out.push(`## ${s.key}`, '');
        out.push(`In scope ${s.cohort.inScope} of ${s.cohort.total}${s.smallN ? ` (n below ${r.minN}: flagged)` : ''}. Excluded: ${Object.entries(s.cohort.excluded).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`, '');
        out.push('| Metric | n | Unmeasured | Estimate | 95% interval | Status |', '| --- | --- | --- | --- | --- | --- |');
        for (const [id, m] of Object.entries(s.metrics)) {
            out.push(`| ${id} | ${m.n} | ${m.unmeasured} | ${estimate(id, m)} | ${interval(m)} | ${m.status} |`);
        }
        out.push('');
    }
    if (r.variants) {
        const v = r.variants;
        out.push(`## Variants by ${v.by}`, '');
        out.push(`Price table v${v.priceTable.version}, dated ${v.priceTable.date}; documents priced with: ${Object.entries(v.documentPriceTables).map(([k, n]) => `v${k} (${n})`).join(', ') || 'none'}. A model missing from the table is unmeasured, never zero.`);
        out.push(`Rates (a baseline, expected to change): compute USD ${v.rates.computePerMinuteUsd} per runner minute, a human touch ${v.rates.minutesPerTouch} min at USD ${v.rates.humanHourlyUsd} per hour.`);
        out.push('Goal met is met over the tasks with a value (needs_judge and unmeasured are counted apart). System time is the banked wall clock of the runs; time a person held the task is not part of it. An unmeasured value is left out of the median and p90 and counted, never a 0.');
        out.push('Pareto: yes when no other variant of the stratum has medians at least as low on system time and total dollars over goal-met tasks; – when not comparable. Variants are not ranked, and only compared within a complexity stratum.', '');
        for (const st of v.strata) {
            out.push(`### ${st.key}`, '');
            out.push('| Variant | n | Goal met | System time median / p90 | Total USD median / p90 | Pareto |', '| --- | --- | --- | --- | --- | --- |');
            for (const x of st.rows) {
                const pareto = x.pareto === null ? '–' : x.pareto ? 'yes' : 'no';
                const g = x.goalMet;
                const goal = `${fmt(g.rate)} (${g.met} met, ${g.partly} partly, ${g.not_met} not met${g.unmeasured ? `, ${g.unmeasured} unmeasured` : ''})${g.status === 'n_below_min' ? ' (n below minimum)' : ''}`;
                const sp = (m, unit) => `${fmt(m.median)} / ${fmt(m.p90)}${unit}${m.unmeasured ? ` (${m.unmeasured} unmeasured)` : ''}${m.status === 'n_below_min' ? ' (n below minimum)' : ''}`;
                out.push(`| ${x.key} | ${x.n} | ${goal} | ${sp(x.systemMs, ' ms')} | ${sp(x.totalUsd, '')} | ${pareto} |`);
            }
            out.push('');
        }
    }
    return `${out.join('\n').trimEnd()}\n`;
};

const USAGE = 'usage: report.mjs <evidence-dir> [--manifest file] [--defects file] [--format md|json] [--min-n N] [--by executor|model|skill-version]';
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export const main = (argv) => {
    const args = { dir: null, manifest: null, defects: null, format: 'md', minN: undefined, by: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--manifest') args.manifest = argv[++i];
        else if (a === '--defects') args.defects = argv[++i];
        else if (a === '--format') args.format = argv[++i];
        else if (a === '--by') args.by = argv[++i];
        else if (a === '--min-n') args.minN = Number(argv[++i]);
        else if (args.dir === null && !a.startsWith('--')) args.dir = a;
        else return { code: 2, stdout: '', stderr: `${USAGE}\n` };
    }
    if (args.dir === null || !['md', 'json'].includes(args.format) || (args.by !== null && !(args.by in VARIANT_KEYS)) || (args.minN !== undefined && !(args.minN >= 1))) {
        return { code: 2, stdout: '', stderr: `${USAGE}\n` };
    }
    try {
        const report = buildReport({
            docs: loadDocs(args.dir),
            manifest: args.manifest ? readJson(args.manifest) : {},
            defects: args.defects ? readJson(args.defects) : null,
            minN: args.minN,
            by: args.by,
        });
        const stdout = args.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
        return { code: 0, stdout, stderr: '' };
    } catch (e) {
        return { code: 2, stdout: '', stderr: `report.mjs: ${e.code ?? e.message}\n` };
    }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { code, stdout, stderr } = main(process.argv.slice(2));
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = code;
}
