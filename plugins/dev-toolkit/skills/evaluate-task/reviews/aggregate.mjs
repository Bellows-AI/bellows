#!/usr/bin/env node
// Count classed review findings over many tasks and name the classes that recur.
//
//   node aggregate.mjs <dir> [--min-tasks <n>] [--format json|md]
//
// <dir> holds `<task>.rounds.json` (collect.mjs) and `<task>.labels.json` (the judge). A rounds file
// without labels is `unlabelled`, never clean; a label set that fails checkLabelSet stops the run.
// A pattern is a class other than `unknown` found in at least `--min-tasks` tasks (default 2).
// Deterministic: no clock, no network, stable order. Exit 2 on usage, unreadable or unsound input.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLASSES, OUTCOMES, SEVERITIES, SOURCES, checkLabelSet } from './lib.mjs';

const USAGE = 'usage: aggregate.mjs <dir> [--min-tasks <n>] [--format json|md]';
const EXAMPLES_PER_CLASS = 3;
const TAXONOMY = JSON.parse(readFileSync(join(fileURLToPath(import.meta.url), '..', 'taxonomy.v1.json'), 'utf8'));
const ADDRESS = Object.fromEntries(TAXONOMY.classes.map((c) => [c.code, c.address]));

const zeros = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));
const share = (n, d) => (d === 0 ? { state: 'unmeasured', reason: 'no findings' } : { state: 'measured', value: Number((n / d).toFixed(3)) });
const SEVERITY_ORDER = { blocker: 0, unknown: 1, nit: 2 };

/** The aggregate of `[{rounds, labels|null}]`, one entry per task. */
export const aggregate = (tasks, { minTasks = 2 } = {}) => {
    const sorted = [...tasks].sort((a, b) => a.rounds.task.localeCompare(b.rounds.task));
    for (const { rounds, labels } of sorted) {
        const problems = labels ? checkLabelSet(labels, rounds) : [];
        if (problems.length) throw new Error(`labels for ${rounds.task} are unsound:\n  ${problems.join('\n  ')}`);
    }
    const sourceOf = new Map();
    const roundsBySource = zeros(SOURCES);
    for (const { rounds } of sorted) {
        for (const r of rounds.rounds) {
            sourceOf.set(`${rounds.task}\n${r.ref}`, r.source);
            if (r.text !== null) roundsBySource[r.source] += 1;
        }
    }
    const labelled = sorted.filter((t) => t.labels);
    const findings = labelled.flatMap(({ rounds, labels }) =>
        labels.findings.map((f) => ({ ...f, task: rounds.task, source: sourceOf.get(`${rounds.task}\n${f.round}`) }))
    );
    const classes = CLASSES.map((code) => {
        const mine = findings.filter((f) => f.class === code);
        const bySource = zeros(SOURCES);
        for (const f of mine) bySource[f.source] += 1;
        const ranked = [...mine].sort(
            (a, b) =>
                SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
                b.confidence - a.confidence ||
                a.task.localeCompare(b.task) ||
                a.round.localeCompare(b.round, 'en', { numeric: true })
        );
        // One example per task first, so a pattern's examples show its spread, then the rest.
        const firstPerTask = ranked.filter((f, i) => ranked.findIndex((g) => g.task === f.task) === i);
        const examples = [...firstPerTask, ...ranked.filter((f) => !firstPerTask.includes(f))]
            .slice(0, EXAMPLES_PER_CLASS)
            .map(({ task, round, source, severity, summary, path }) => ({ task, round, source, severity, summary, ...(path ? { path } : {}) }));
        return {
            class: code,
            findings: mine.length,
            tasks: new Set(mine.map((f) => f.task)).size,
            blockers: mine.filter((f) => f.severity === 'blocker').length,
            ...Object.fromEntries(OUTCOMES.filter((o) => o !== 'unknown').map((o) => [o, mine.filter((f) => f.outcome === o).length])),
            bySource,
            address: ADDRESS[code],
            examples,
        };
    })
        .filter((c) => c.findings > 0)
        .sort((a, b) => b.tasks - a.tasks || b.blockers - a.blockers || b.findings - a.findings || a.class.localeCompare(b.class));
    const noise = Object.fromEntries(
        SOURCES.map((s) => {
            const mine = findings.filter((f) => f.source === s);
            const rejected = mine.filter((f) => f.outcome === 'rejected').length;
            return [s, { findings: mine.length, rejected, rejectedShare: share(rejected, mine.length) }];
        })
    );
    return {
        schemaVersion: 1,
        minTasks,
        tasks: {
            withRounds: sorted.filter((t) => t.rounds.rounds.some((r) => r.text !== null)).length,
            labelled: labelled.length,
            unlabelled: sorted.filter((t) => !t.labels && t.rounds.rounds.some((r) => r.text !== null)).map((t) => t.rounds.task),
        },
        rounds: { bySource: roundsBySource, clean: labelled.reduce((n, t) => n + t.labels.clean.length, 0) },
        findings: {
            total: findings.length,
            bySeverity: Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length])),
            byOutcome: Object.fromEntries(OUTCOMES.map((o) => [o, findings.filter((f) => f.outcome === o).length])),
            unknownShare: share(findings.filter((f) => f.class === 'unknown').length, findings.length),
        },
        patterns: classes.filter((c) => c.class !== 'unknown' && c.tasks >= minTasks).map((c) => c.class),
        classes,
        noise,
        unmeasured: sorted.flatMap((t) => t.rounds.unmeasured.map((u) => ({ task: t.rounds.task, ...u }))),
    };
};

const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\s+/g, ' ');

export const markdown = (a) => {
    const lines = [
        `Tasks with review rounds: ${a.tasks.withRounds}, labelled ${a.tasks.labelled}${a.tasks.unlabelled.length ? `, unlabelled ${a.tasks.unlabelled.length}` : ''}.`,
        `Findings: ${a.findings.total} (blocker ${a.findings.bySeverity.blocker}, nit ${a.findings.bySeverity.nit}); fixed ${a.findings.byOutcome.fixed}, rejected ${a.findings.byOutcome.rejected}, deferred ${a.findings.byOutcome.deferred}.`,
        '',
        `## Patterns (a class in at least ${a.minTasks} tasks)`,
        '',
    ];
    const patterns = a.classes.filter((c) => a.patterns.includes(c.class));
    if (!patterns.length) lines.push('None.', '');
    for (const c of patterns) {
        lines.push(`### ${c.class} — ${c.tasks} tasks, ${c.findings} findings, ${c.blockers} blockers`, '', `Address: ${c.address}`, '');
        for (const e of c.examples) lines.push(`- ${e.task} ${e.round} (${e.source}, ${e.severity})${e.path ? ` \`${e.path}\`` : ''}: ${e.summary}`);
        lines.push('');
    }
    lines.push('## Classes', '', '| Class | Tasks | Findings | Blockers | Fixed | Rejected | Deferred |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const c of a.classes) lines.push(`| ${c.class} | ${c.tasks} | ${c.findings} | ${c.blockers} | ${c.fixed} | ${c.rejected} | ${c.deferred} |`);
    lines.push('', '## Reviewer noise (rejected share per source)', '', '| Source | Rounds | Findings | Rejected | Share |', '| --- | --- | --- | --- | --- |');
    for (const s of SOURCES) {
        const n = a.noise[s];
        const sh = n.rejectedShare.state === 'measured' ? n.rejectedShare.value : 'unmeasured';
        lines.push(`| ${s} | ${a.rounds.bySource[s]} | ${n.findings} | ${n.rejected} | ${sh} |`);
    }
    if (a.unmeasured.length) {
        lines.push('', '## Unmeasured', '');
        for (const u of a.unmeasured) lines.push(`- ${u.task} ${u.source}: ${cell(u.reason)}`);
    }
    return `${lines.join('\n')}\n`;
};

const readTasks = (dir, read, list) =>
    list(dir)
        .filter((f) => f.endsWith('.rounds.json'))
        .sort()
        .map((f) => {
            const labelsFile = f.replace(/\.rounds\.json$/, '.labels.json');
            return {
                rounds: JSON.parse(read(join(dir, f))),
                labels: list(dir).includes(labelsFile) ? JSON.parse(read(join(dir, labelsFile))) : null,
            };
        });

export const main = (argv, { read = (f) => readFileSync(f, 'utf8'), list = (d) => readdirSync(d) } = {}) => {
    try {
        let dir = null;
        let minTasks = 2;
        let format = 'json';
        for (let i = 0; i < argv.length; i++) {
            if (argv[i] === '--min-tasks') minTasks = Number(argv[++i]);
            else if (argv[i] === '--format') format = argv[++i];
            else if (!dir && !argv[i].startsWith('--')) dir = argv[i];
            else throw new Error(USAGE);
        }
        if (!dir || !Number.isInteger(minTasks) || minTasks < 1 || !['json', 'md'].includes(format)) throw new Error(USAGE);
        const result = aggregate(readTasks(dir, read, list), { minTasks });
        return { code: 0, out: format === 'md' ? markdown(result) : `${JSON.stringify(result, null, 2)}\n`, err: '' };
    } catch (err) {
        return { code: 2, out: '', err: `aggregate.mjs: ${err.message}\n` };
    }
};

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const { code, out, err } = main(process.argv.slice(2));
    process.stdout.write(out);
    process.stderr.write(err);
    process.exitCode = code;
}
