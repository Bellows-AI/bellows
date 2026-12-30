#!/usr/bin/env node
// Prints a requirements contract as the sheet its owner approves: every rule beside the text it comes from, an allowed,
// a forbidden and an undecided case per action, and what the draft assumes or leaves out.
//   node scripts/spec-review.mjs [--since <git ref>] <requirements.yaml>
// --since adds what changed from the contract at that ref, such as the approved one on the default branch.
// Exit: 0 printed, 1 the contract is invalid, 2 usage or a ref without the contract.
// It judges nothing: scripts/spec-solve.mjs looks for gaps and conflicts, and only the owner approves.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { approvalOf, checkContract, hashOf, readRepoFile } from './spec-requirements.mjs';

const list = (value) => (value === undefined ? [] : [value].flat());
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const showWhen = (when) =>
    Object.entries(when)
        .map(([input, value]) => `${input} = ${list(value).join(' or ')}`)
        .join(', ');

/** Whether some input meets both conditions. */
const overlap = (a, b) =>
    Object.entries(a).every(([input, value]) => !(input in b) || list(value).some((v) => list(b[input]).includes(v)));

/** Per action that changes something or that a rule forbids: who may, who must not, and what nobody decided. */
export function examplesOf(contract) {
    const { actions, guarantees, decisions } = contract;
    const forbids = (rule, id) => list(rule.must_not).includes(id);
    return actions
        .filter(({ id, changes }) => changes !== undefined || guarantees.some((rule) => forbids(rule, id)))
        .map(({ id, by }) => {
            const rows = decisions.filter((row) => row.by === by);
            const takes = rows.filter((row) => list(row.then).includes(id));
            const undecided = (item) => item.open !== undefined || list(item.then).length > 1;
            return {
                action: id,
                by,
                allowed: takes.filter((row) => !undecided(row)),
                forbidden: guarantees
                    .filter((rule) => forbids(rule, id))
                    .map((rule) => ({ rule, rows: rows.filter((row) => overlap(rule.when, row.when)) })),
                undecided: [...takes.filter(undecided), ...guarantees.filter((rule) => rule.open && forbids(rule, id))],
            };
        });
}

/** What a reader should not take for granted. */
export function flagsOf(contract) {
    const { actions, assumptions, decisions, guarantees, inputs, scenarios, unknowns } = contract;
    const ruled = new Set(guarantees.flatMap((rule) => [rule.must, rule.must_not, rule.eventually].flatMap(list)));
    const read = new Set([...guarantees, ...decisions].flatMap(({ when }) => Object.keys(when)));
    return [
        ...unknowns.filter((u) => !u.decided).map((u) => `${u.id} is not decided: ${u.question}`),
        ...assumptions.filter((a) => !a.sources).map((a) => `${a.id} is assumed, with no source: ${a.statement}`),
        ...actions
            .filter((a) => a.changes && !ruled.has(a.id))
            .map((a) => `No guarantee speaks of ${a.id}: ${a.meaning}`),
        ...guarantees
            .filter((rule) => !scenarios.some((scenario) => scenario.id.startsWith(`${rule.id}.`)))
            .map((rule) => `${rule.id} has no scenario`),
        ...inputs.filter((i) => !read.has(i.id)).map((i) => `No rule reads ${i.id}`),
    ];
}

const SECTIONS = [
    'sources',
    'inputs',
    'events',
    'actions',
    'assumptions',
    'guarantees',
    'scenarios',
    'decisions',
    'unknowns',
];

/** Every id that is new, gone or different, and whether that touches what an approval rests on. */
export function changesOf(before, after) {
    const changes = [];
    for (const field of ['origin', 'scope'])
        if (!same(before[field], after[field])) changes.push({ id: field, change: 'changed', section: field });
    for (const section of SECTIONS) {
        const old = new Map(list(before[section]).map((entry) => [entry.id, entry]));
        const now = new Map(list(after[section]).map((entry) => [entry.id, entry]));
        for (const id of old.keys()) if (!now.has(id)) changes.push({ id, change: 'removed', section });
        for (const [id, entry] of now) {
            if (!old.has(id)) changes.push({ id, change: 'added', section });
            else if (!same(old.get(id), entry))
                changes.push({ id, change: 'changed', section, before: old.get(id), after: entry });
        }
    }
    return changes;
}

/** The sheet, as Markdown. `spans` says where each source was found. */
export function sheetOf(contract, spans, before) {
    const out = [];
    const sources = new Map([...contract.sources, ...contract.unknowns].map((entry) => [entry.id, entry]));
    const cite = (id) => {
        const { path, quote, question, decided } = sources.get(id);
        if (question) return `  - ${id}, the owner: ${question} ${decided ?? 'Not decided.'}`;
        return `  - ${id}, ${path}:${spans[id].line}: "${quote.trim().replace(/\s+/g, ' ')}"`;
    };
    const section = (title, lines, none) => out.push(`## ${title}`, '', ...(lines.length > 0 ? lines : [none]), '');

    const state = { pending: 'waits for approval', approved: 'approved', changed: 'CHANGED since it was approved' };
    out.push(`# ${contract.id}, revision ${contract.revision}: ${state[approvalOf(contract)]}`, '');
    out.push(`Content: \`${hashOf(contract)}\``, '', `Scope: ${contract.scope.trim()}`, '');

    if (before) {
        const lines = changesOf(before, contract).flatMap(({ id, change, before: old, after: now }) => {
            if (!old) return [`- ${id} ${change}`];
            const fields = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(
                (f) => !same(old[f], now[f])
            );
            const show = (value) => (value === undefined ? 'nothing' : JSON.stringify(value));
            return [`- ${id} ${change}`, ...fields.map((f) => `  - ${f}: ${show(old[f])} -> ${show(now[f])}`)];
        });
        section(`Changed since revision ${before.revision}`, lines, 'Nothing.');
    }
    section(
        'Look at these first',
        flagsOf(contract).map((flag) => `- ${flag}`),
        'Nothing to flag.'
    );

    const cases = examplesOf(contract).flatMap(({ action, by, allowed, forbidden, undecided }) => [
        `- **${action}**, by ${by}`,
        ...allowed.map((row) => `  - allowed (${row.id}): ${showWhen(row.when)}`),
        ...(allowed.length > 0 ? [] : ['  - allowed: never']),
        ...forbidden.map(({ rule, rows }) => {
            const instead = rows.map((row) => `${row.id} says ${list(row.then).join(' or ')}`).join(', ');
            return `  - forbidden (${rule.id}): ${showWhen(rule.when)}. ${instead || 'No row covers it'}`;
        }),
        ...undecided.map((item) => {
            const why = list(item.open).join(', ') || `a choice between ${list(item.then).join(' and ')}`;
            return `  - undecided (${item.id}, ${why}): ${showWhen(item.when)}`;
        }),
    ]);
    section('Cases', cases, 'No action changes anything.');

    const rules = contract.guarantees.flatMap((rule) => [
        `- **${rule.id}** ${rule.statement.trim()}`,
        ...list(rule.sources).map(cite),
        ...list(rule.assumes).map((id) => `  - rests on ${id}`),
        ...contract.scenarios
            .filter((scenario) => scenario.id.startsWith(`${rule.id}.`))
            .map((scenario) => `  - ${scenario.id}: ${scenario.name.trim()}. Then ${list(scenario.then).join(' or ')}`),
    ]);
    section('Rules and where they come from', rules, '');
    const assumed = contract.assumptions.flatMap(({ id, statement, sources: from }) => [
        `- **${id}** ${statement.trim()}`,
        ...list(from).map(cite),
    ]);
    section('Assumptions', assumed, '');
    const questions = contract.unknowns.map(({ id, question, today, options, decided }) =>
        decided
            ? `- **${id}** ${question.trim()} Decided: ${decided.trim()}`
            : `- **${id}** ${question.trim()} Today: ${today.trim()} Options: ${options.map((o) => o.trim()).join(' / ')}`
    );
    section('Questions', questions, '');
    return out.join('\n');
}

/** The contract at a git ref, or null when it is not there. */
function atRef(ref, file) {
    const dir = dirname(resolve(file));
    const name = `./${resolve(file).slice(dir.length + 1)}`;
    const { status, stdout } = spawnSync('git', ['show', '--end-of-options', `${ref}:${name}`], {
        cwd: dir,
        encoding: 'utf8',
    });
    return status === 0 ? parse(stdout) : null;
}

/** The command: prints through `print` and answers the exit code. */
export function main(args, print = console.log) {
    const since = args[0] === '--since' ? args[1] : undefined;
    const files = args[0] === '--since' ? args.slice(2) : args;
    if (files.length !== 1 || files[0].startsWith('-') || since === '') {
        print('usage: node scripts/spec-review.mjs [--since <git ref>] <requirements.yaml>');
        return 2;
    }
    let text;
    try {
        text = readFileSync(files[0], 'utf8');
    } catch (e) {
        print(`${files[0]}: cannot be read: ${e instanceof Error ? e.message : e}`);
        return 2;
    }
    const { errors, contract, spans } = checkContract(text, readRepoFile);
    if (contract === null) {
        for (const { line, col, message } of errors) print(`${files[0]}:${line}:${col}: error: ${message}`);
        return 1;
    }
    const before = since === undefined ? undefined : atRef(since, files[0]);
    if (before === null) {
        print(`${files[0]}: is not at ${since}`);
        return 2;
    }
    print(sheetOf(contract, spans, before));
    return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
    process.exitCode = main(process.argv.slice(2));
