#!/usr/bin/env node
// Prints a requirements contract as the sheet its owner approves: every rule beside the text it comes from, an allowed,
// a forbidden and an undecided case per action, and what the draft assumes or leaves out. All that the approval hash
// covers is on the sheet.
//   node scripts/spec-review.mjs [--since <git ref>] <requirements.yaml>
// --since adds what changed from the contract at that ref: name one where it was approved.
// Exit: 0 printed, 1 the contract is invalid, 2 usage or a ref without a readable contract.
// It judges nothing: scripts/spec-solve.mjs looks for gaps and conflicts, and only the owner approves.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { approvalOf, checkContract, hashOf, readRepoFile } from './spec-requirements.mjs';

const list = (value) => (value === undefined ? [] : [value].flat());
const same = isDeepStrictEqual;
/** Text of a contract on one line, safe inside a bullet. */
const line = (text) => `${text}`.trim().replace(/\s+/g, ' ').replaceAll('<', '\\<');
const either = (value) => list(value).join(' or ');
const showWhen = (when) =>
    Object.entries(when)
        .map(([input, value]) => `${input} = ${either(value)}`)
        .join(', ');
const OBLIGATIONS = ['must', 'must_not', 'eventually'];
/** A guarantee as the tools read it, which its prose may miss. */
const showRule = (rule) =>
    `when ${showWhen(rule.when)}: ${OBLIGATIONS.filter((name) => rule[name] !== undefined)
        .map((name) => `${name.replace('_', ' ')} ${either(rule[name])}`)
        .join(', ')}`;

/** Whether some input that no assumption excludes meets all the conditions. */
function permitted(contract, ...conditions) {
    const excluded = contract.assumptions.flatMap(({ excludes }) => (excludes === undefined ? [] : [excludes]));
    const read = new Set([...conditions, ...excluded].flatMap(Object.keys));
    const allows = (when, input) => Object.entries(when).every(([id, value]) => list(value).includes(input[id]));
    const search = ([id, ...rest], input) => {
        if (id === undefined) return !excluded.some((when) => allows(when, input));
        const values = contract.inputs.find((entry) => entry.id === id).values ?? [true, false];
        return values
            .filter((value) => conditions.every((when) => !(id in when) || list(when[id]).includes(value)))
            .some((value) => search(rest, { ...input, [id]: value }));
    };
    return search([...read], {});
}

/** The rules a row goes against: it allows what one forbids, or something else than what one demands. */
export function againstOf(contract, row) {
    const mine = contract.actions.filter(({ by }) => by === row.by).map(({ id }) => id);
    return contract.guarantees
        .filter((rule) => permitted(contract, rule.when, row.when))
        .filter((rule) => {
            const must = list(rule.must).filter((id) => mine.includes(id));
            const strays = must.length > 0 && list(row.then).some((id) => !must.includes(id));
            return strays || list(row.then).some((id) => list(rule.must_not).includes(id));
        });
}

/** Per action: the rows that allow it, the rules that forbid it, and the rows and rules nobody decided. */
export function examplesOf(contract) {
    const { actions, guarantees, decisions } = contract;
    const names = (rule, id) => OBLIGATIONS.some((obligation) => list(rule[obligation]).includes(id));
    const undecided = (item) => item.open !== undefined || list(item.then).length > 1;
    return actions.map(({ id, by }) => {
        const rows = decisions.filter((row) => row.by === by);
        const takes = rows.filter((row) => list(row.then).includes(id));
        return {
            action: id,
            by,
            allowed: takes.filter((row) => !undecided(row)),
            forbidden: guarantees
                .filter((rule) => list(rule.must_not).includes(id))
                .map((rule) => ({ rule, rows: rows.filter((row) => permitted(contract, rule.when, row.when)) })),
            undecided: [...takes.filter(undecided), ...guarantees.filter((rule) => rule.open && names(rule, id))],
        };
    });
}

/** What a reader should not take for granted. */
export function flagsOf(contract) {
    const { actions, assumptions, decisions, guarantees, inputs, scenarios, unknowns } = contract;
    const ruled = new Set(guarantees.flatMap((rule) => OBLIGATIONS.flatMap((name) => list(rule[name]))));
    const read = new Set([...guarantees, ...decisions].flatMap(({ when }) => Object.keys(when)));
    const against = decisions.flatMap((row) =>
        againstOf(contract, row).map((rule) => `${row.id} goes against ${rule.id}`)
    );
    return [
        ...against,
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

/** Every id that is new, gone or different, with its old and new entry. */
export function changesOf(before, after) {
    const changes = [];
    for (const field of ['id', 'origin', 'scope'])
        if (!same(before[field], after[field]))
            changes.push({
                id: field,
                change: 'changed',
                before: { text: before[field] },
                after: { text: after[field] },
            });
    for (const section of SECTIONS) {
        const old = new Map(list(before[section]).map((entry) => [entry.id, entry]));
        const now = new Map(list(after[section]).map((entry) => [entry.id, entry]));
        for (const [id, entry] of old)
            if (!now.has(id)) changes.push({ id, change: 'removed', before: entry, after: {} });
        for (const [id, entry] of now) {
            if (!old.has(id)) changes.push({ id, change: 'added', before: {}, after: entry });
            else if (!same(old.get(id), entry))
                changes.push({ id, change: 'changed', before: old.get(id), after: entry });
        }
    }
    return changes;
}

const STATES = { pending: 'waits for approval', approved: 'approved', changed: 'CHANGED since it was approved' };

function changeLines(before, after) {
    const show = (value) =>
        value === undefined ? 'nothing' : line(typeof value === 'string' ? value : JSON.stringify(value));
    const lines = changesOf(before, after).flatMap(({ id, change, before: old, after: now }) => {
        const fields = [...new Set([...Object.keys(old), ...Object.keys(now)])];
        const moved = fields.filter((field) => field !== 'id' && !same(old[field], now[field]));
        return [
            `- ${id} ${change}`,
            ...moved.map((field) => `  - ${field}: ${show(old[field])} -> ${show(now[field])}`),
        ];
    });
    if (lines.length > 0 || hashOf(before) === hashOf(after)) return lines;
    return ['- Only the revision or the order of the entries.'];
}

/** The sheet, as Markdown. `spans` says where each source was found. */
export function sheetOf(contract, spans, before) {
    const out = [];
    const sources = new Map([...contract.sources, ...contract.unknowns].map((entry) => [entry.id, entry]));
    const cite = (id) => {
        const { path, quote, question, decided } = sources.get(id);
        if (question) return `  - ${id}, the owner: ${line(question)} ${line(decided ?? 'Not decided.')}`;
        return `  - ${id}, ${path}:${spans[id].line}: "${line(quote)}"`;
    };
    const section = (title, lines, none = 'None.') =>
        out.push(`## ${title}`, '', ...(lines.length > 0 ? lines : [none]), '');

    out.push(`# ${contract.id}, revision ${contract.revision}: ${STATES[approvalOf(contract)]}`, '');
    out.push(
        `Content: \`${hashOf(contract)}\``,
        '',
        `Origin: ${line(contract.origin)}`,
        '',
        `Scope: ${line(contract.scope)}`,
        ''
    );

    if (before)
        section(
            `Changed since revision ${before.revision}, which was ${{ pending: 'NOT approved', changed: 'NOT approved as it stood', approved: 'approved' }[approvalOf(before)]}`,
            changeLines(before, contract),
            'Nothing.'
        );
    section(
        'Look at these first',
        flagsOf(contract).map((flag) => `- ${line(flag)}`),
        'Nothing to flag.'
    );

    const open = [...contract.decisions, ...contract.guarantees, ...contract.assumptions].filter((item) => item.open);
    const today = (item) => {
        if (item.then) return `${showWhen(item.when)}. Today: ${either(item.then)}`;
        return item.when ? showRule(item) : line(item.statement);
    };
    section(
        'Not decided',
        open.map((item) => `- ${item.id} waits for ${list(item.open).join(', ')}: ${today(item)}`)
    );

    const cases = examplesOf(contract).flatMap(({ action, by, allowed, forbidden, undecided }) => [
        `- **${action}**, by ${line(by)}`,
        ...allowed.map((row) => {
            const against = againstOf(contract, row).map((rule) => rule.id);
            const but = against.length > 0 ? `. AGAINST ${against.join(', ')}` : '';
            return `  - allowed (${row.id}, because of ${list(row.because).join(', ')}): ${showWhen(row.when)}${but}`;
        }),
        ...(allowed.length + undecided.length > 0 ? [] : ['  - allowed: never']),
        ...forbidden.map(({ rule, rows }) => {
            const instead = rows.map((row) => `${row.id} says ${either(row.then)}`).join(', ');
            return `  - forbidden (${rule.id}): ${showWhen(rule.when)}. ${instead || 'No row covers it'}`;
        }),
        ...undecided.map((item) => {
            const why = list(item.open).join(', ') || `a choice between ${list(item.then).join(' and ')}`;
            const because = item.because === undefined ? '' : `, because of ${list(item.because).join(', ')}`;
            return `  - undecided (${item.id}, ${why}${because}): ${showWhen(item.when)}`;
        }),
    ]);
    section('Cases', cases);

    const rules = contract.guarantees.flatMap((rule) => [
        `- **${rule.id}** ${line(rule.statement)}`,
        `  - as checked: ${showRule(rule)}`,
        ...list(rule.sources).map(cite),
        ...list(rule.assumes).map((id) => `  - rests on ${id}`),
        ...contract.scenarios
            .filter((scenario) => scenario.id.startsWith(`${rule.id}.`))
            .map(({ id, name, after, when, then }) => {
                const first = after === undefined ? '' : ` After ${list(after).join(', ')}.`;
                return `  - ${id}: ${line(name)}.${first} When ${showWhen(when)}, then ${either(then)}`;
            }),
    ]);
    section('Rules and where they come from', rules);
    const assumed = contract.assumptions.flatMap(({ id, statement, sources: from, excludes }) => [
        `- **${id}** ${line(statement)}`,
        ...(excludes === undefined ? [] : [`  - so this never occurs: ${showWhen(excludes)}`]),
        ...list(from).map(cite),
    ]);
    section('Assumptions', assumed);
    const questions = contract.unknowns.flatMap(({ id, question, today: now, options, decided }) => [
        `- **${id}** ${line(question)} ${decided ? `Decided: ${line(decided)}` : 'NOT DECIDED.'}`,
        `  - when it was asked: ${line(now)}`,
        ...list(options).map((option) => `  - option: ${line(option)}`),
    ]);
    section('Questions', questions);
    const changes = (item) => (item.changes === undefined ? '' : ` Changes ${list(item.changes).join(', ')}.`);
    section('Words', [
        ...contract.inputs.map(
            ({ id, type, values, meaning }) =>
                `- ${id} (${type}: ${(values ?? [true, false]).join(', ')}): ${line(meaning)}`
        ),
        ...contract.events.map((event) => `- ${event.id}, not ours to decide: ${line(event.meaning)}${changes(event)}`),
        ...contract.actions.map(
            (action) => `- ${action.id}, by ${line(action.by)}: ${line(action.meaning)}${changes(action)}`
        ),
    ]);
    const cited = new Set([...contract.guarantees, ...contract.assumptions].flatMap((item) => list(item.sources)));
    const loose = contract.sources.filter(({ id }) => !cited.has(id)).map(({ id }) => cite(id).trim());
    if (loose.length > 0) section('Sources no rule cites', loose);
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
    if (status !== 0) return null;
    try {
        const contract = parse(stdout);
        return contract !== null && typeof contract === 'object' && !Array.isArray(contract) ? contract : null;
    } catch {
        return null;
    }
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
        print(`${files[0]}: no readable contract at ${since}`);
        return 2;
    }
    print(sheetOf(contract, spans, before));
    return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
    process.exitCode = main(process.argv.slice(2));
