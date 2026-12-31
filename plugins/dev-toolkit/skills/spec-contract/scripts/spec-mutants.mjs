#!/usr/bin/env node
// Breaks a TLA+ model on purpose and asks whether the expectations taken from its contract notice.
//   sh contract.sh mutants [--write <dir>] <mutants.yaml>...
// For the unchanged model and each mutant it prints every broken guarantee and unreachable scenario, with the steps
// that lead there, and every guarantee that holds only because nothing exercises it. --write saves each model with one
// config per expectation, for `npx tla <dir>/<mutant>/<Module>.tla -config <dir>/<mutant>/<expectation>.cfg`.
// Exit: 0 the model meets every expectation and every mutant is noticed as stated or proved equivalent, 1 a finding,
// 2 a file it cannot read, 3 the checker failed.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from 'tla';
import { parseDocument } from 'yaml';
import { checkContract, hashOf, readerFor } from './spec-requirements.mjs';

const FORMS = ['always', 'step', 'eventually'];
const SCENARIO_FORMS = ['reach', 'take'];
const list = (value) => (value === undefined ? [] : [value].flat());
const operator = (id) => `Expect_${id}`;
/** What the proof of an equivalent mutant is called in the unchanged model. */
const proofOf = (mutant) => `same_as_${mutant.id}`;

/** The fields of each entry; a trailing `?` makes one optional. An unknown field would be a check nobody runs. */
const FIELDS = {
    suite: ['module', 'contract', 'content', 'constants', 'scenarios', 'guarantees', 'left_out', 'mutants'],
    scenarios: ['id', 'from', 'meaning', ...SCENARIO_FORMS.map((form) => `${form}?`)],
    guarantees: ['id', 'from', 'exercised_by', ...FORMS.map((form) => `${form}?`)],
    left_out: ['from', 'because'],
    mutants: ['id', 'meaning', 'edits', 'breaks?', 'equivalent?'],
    edits: ['find', 'replace'],
    equivalent: ['because', 'definition', 'over?'],
};

/** What is wrong with the fields of one entry. */
function fieldProblems(entry, kind) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return ['is not a map'];
    const names = FIELDS[kind].map((field) => field.replace('?', ''));
    return [
        ...Object.keys(entry)
            .filter((key) => !names.includes(key))
            .map((key) => `has an unknown field: ${key}`),
        ...FIELDS[kind]
            .filter((field) => !field.endsWith('?') && entry[field] == null)
            .map((field) => `lacks ${field}`),
    ];
}

/** The problems of a suite's shape, asked before anything reads its entries. */
function shapeProblems(suite) {
    const problems = fieldProblems(suite, 'suite');
    if (problems.length > 0) return problems.map((problem) => `the suite ${problem}`);
    for (const kind of ['scenarios', 'guarantees', 'left_out', 'mutants']) {
        if (!Array.isArray(suite[kind])) {
            problems.push(`${kind}: must be a list`);
            continue;
        }
        suite[kind].forEach((entry, i) => {
            const name = entry?.id ?? `${kind}[${i}]`;
            const inner =
                kind !== 'mutants'
                    ? []
                    : [
                          ...(Array.isArray(entry?.edits) && entry.edits.length > 0 ? entry.edits : [null]).flatMap(
                              (edit) => fieldProblems(edit, 'edits').map((problem) => `an edit ${problem}`)
                          ),
                          ...(entry?.equivalent === undefined ? [] : fieldProblems(entry.equivalent, 'equivalent')),
                      ];
            for (const problem of [...fieldProblems(entry, kind), ...inner]) problems.push(`${name}: ${problem}`);
        });
    }
    return problems;
}

/** The names a module defines, which an expectation may not lean on: a mutant could change what they mean. */
const definedIn = (source) => new Set([...source.matchAll(/^(\w+)(?:\([^)]*\))?\s*==/gm)].map((match) => match[1]));
const namesIn = (formula) => formula.replace(/"[^"]*"/g, '').match(/[A-Za-z_]\w*/g) ?? [];

/** The model with a mutant's edits; throws unless each one changes exactly one place. */
export function mutate(source, { id, edits }) {
    return edits.reduce((text, { find, replace }) => {
        const places = text.split(find).length - 1;
        if (places !== 1) throw new Error(`${id}: ${JSON.stringify(find)} is in the model ${places} times, not once`);
        if (find === replace) throw new Error(`${id}: ${JSON.stringify(find)} is replaced by itself`);
        return text.replace(find, () => replace);
    }, source);
}

/** Every problem of a suite, as text. `rules` are the ids of the contract's guarantees and scenarios. */
export function problemsOf(suite, source, rules) {
    const problems = [];
    const say = (id, message) => problems.push(`${id}: ${message}`);
    const { scenarios, guarantees, mutants } = suite;
    const expectations = [...scenarios, ...guarantees];

    const seen = new Set();
    for (const { id } of [...expectations, ...mutants]) {
        if (!/^[a-z]+(_[a-z]+)*$/.test(id)) say(id, 'is not a snake_case id');
        if (seen.has(id) || id === 'unchanged') say(id, 'is used twice');
        seen.add(id);
    }

    const defined = definedIn(source);
    for (const expectation of expectations) {
        const forms = (scenarios.includes(expectation) ? SCENARIO_FORMS : FORMS).filter((form) => form in expectation);
        if (forms.length !== 1) say(expectation.id, 'needs exactly one formula');
        for (const name of new Set(forms.flatMap((form) => namesIn(expectation[form]))))
            if (defined.has(name)) say(expectation.id, `uses ${name}, which the model defines and a mutant may change`);
        if (list(expectation.from).length === 0) say(expectation.id, 'names no rule of the contract');
    }
    for (const { id, exercised_by: by } of guarantees)
        if (!scenarios.some((scenario) => scenario.id === by)) say(id, `exercised_by names no scenario: ${by}`);

    const covered = new Set(expectations.flatMap(({ from }) => list(from)));
    const leftOut = suite.left_out.flatMap(({ from }) => list(from));
    for (const id of [...covered, ...leftOut]) if (!rules.includes(id)) say(id, 'is not in the contract');
    for (const id of leftOut) if (covered.has(id)) say(id, 'is left out and covered at once');
    for (const id of rules)
        if (!covered.has(id) && !leftOut.includes(id)) say(id, 'has no expectation and is not left out');

    for (const { id, breaks, equivalent } of mutants) {
        if (list(breaks).length === 0 && equivalent === undefined) say(id, 'needs either breaks or equivalent');
        if (breaks !== undefined && equivalent !== undefined) say(id, 'needs either breaks or equivalent');
        for (const name of list(breaks))
            if (!expectations.some((expectation) => expectation.id === name)) say(id, `breaks names nothing: ${name}`);
    }
    return problems;
}

/** A definition of the module, up to the blank line that ends it. */
function definitionOf(source, name) {
    const start = source.search(new RegExp(`^${name}(\\(\\w+\\))? ==`, 'm'));
    const end = source.indexOf('\n\n', start);
    if (start < 0 || end < 0) throw new Error(`the model has no definition ${name} with at most one argument`);
    return { before: source.slice(0, start), text: source.slice(start, end), after: source.slice(end) };
}

/** Every definition of the module that `root` uses, itself included, however indirectly. */
function reachedFrom(source, root) {
    const defined = definedIn(source);
    const reached = new Set([root]);
    for (const name of reached)
        for (const used of namesIn(definitionOf(source, name).text)) if (defined.has(used)) reached.add(used);
    return reached;
}

/**
 * The edited definition under a new name, and the claim that it always equals the old one. Where that claim holds in
 * every state of the unchanged model, both models take the same steps from the same states, so they are the same.
 */
function proofFor(source, mutant) {
    const { definition: name, over } = mutant.equivalent;
    const old = definitionOf(source, name);
    const edited = definitionOf(mutate(source, mutant), name);
    if (old.before !== edited.before || old.after !== edited.after)
        throw new Error(`${mutant.id}: called equivalent, but it edits more than ${name}`);
    if (`${old.text}${edited.text}`.includes("'"))
        throw new Error(`${mutant.id}: ${name} speaks of the next state, so comparing its values proves nothing`);
    if (reachedFrom(source, 'Init').has(name))
        throw new Error(`${mutant.id}: ${name} shapes the first states, which may then be states nobody compared`);
    const takes = old.text.startsWith(`${name}(`);
    if (takes !== (over !== undefined))
        throw new Error(`${mutant.id}: over must give the values of ${name}'s argument`);
    let uses = 0;
    // The values compared must be the ones the model asks about: an empty set would prove anything.
    for (const [side, offset] of [
        [old.before, 0],
        [old.after, old.before.length + old.text.length],
    ]) {
        for (const use of side.matchAll(new RegExp(`\\b${name}\\(([^)]*)\\)`, 'g'))) {
            const bound = [...source.slice(0, offset + use.index).matchAll(/(\w+) \\in (\w+)/g)]
                .filter((match) => match[1] === use[1])
                .at(-1)?.[2];
            uses += 1;
            if (bound !== over)
                throw new Error(`${mutant.id}: the model asks ${use[0]} over ${bound}, not over ${over}`);
        }
    }
    if (takes && uses === 0) throw new Error(`${mutant.id}: the model never asks ${name}`);
    const renamed = `Mutant_${mutant.id}`;
    const claim = takes ? `\\A x \\in ${over} : ${name}(x) = ${renamed}(x)` : `${name} = ${renamed}`;
    return `${edited.text.replace(name, renamed)}\n${operator(proofOf(mutant))} == ${claim}`;
}

/** The model with every expectation added as a definition of its own. */
function withExpectations(source, suite, proofs = []) {
    const formulas = [
        ...suite.scenarios.map(({ id, reach, take }) => [
            id,
            take === undefined ? `~(${reach})` : `[][~(${take})]_vars`,
        ]),
        ...suite.guarantees.map(({ id, always, step, eventually }) => [
            id,
            step === undefined ? (always ?? eventually) : `[][${step}]_vars`,
        ]),
    ];
    const end = source.lastIndexOf('\n====');
    if (end < 0) throw new Error('the model has no closing line');
    const added = [
        ...formulas.map(([id, formula]) => `${operator(id)} == ${formula}`),
        ...proofs.map((mutant) => proofFor(source, mutant)),
    ].join('\n');
    return `${source.slice(0, end)}\n${added}${source.slice(end)}`;
}

function configOf(suite, id, { step, take, eventually }) {
    const constants = Object.entries(suite.constants).map(
        ([name, value]) => `    ${name} = ${`${value}`.toUpperCase()}`
    );
    return [
        'CONSTANTS',
        ...constants,
        `SPECIFICATION ${eventually === undefined ? 'Spec' : 'FairSpec'}`,
        'CHECK_DEADLOCK FALSE',
        `${(step ?? take ?? eventually) === undefined ? 'INVARIANTS' : 'PROPERTIES'} ${operator(id)}`,
        '',
    ].join('\n');
}

const VIOLATIONS = ['invariant-violation', 'property-violation', 'liveness-violation'];

/** Whether the formula holds, and the steps to the state that breaks it. Any other answer of the checker throws. */
async function holds(source, config, id) {
    // A search never yields, so a row of them would starve a test runner's heartbeat.
    await new Promise((resolve) => setImmediate(resolve));
    const { status, violation } = await check({ source, config, workers: 1, onPrint: () => {} });
    if (status === 'success') return { holds: true, steps: [] };
    if (!VIOLATIONS.includes(status) || violation?.name !== operator(id))
        throw new Error(`${id}: the checker answered ${status} ${violation?.name ?? ''}`.trim());
    return { holds: false, steps: violation.trace.map((state) => state.action).filter(Boolean) };
}

/** One model against every expectation. */
async function judge(source, suite) {
    const missed = [];
    for (const scenario of suite.scenarios) {
        const answer = await holds(source, configOf(suite, scenario.id, scenario), scenario.id);
        if (answer.holds) missed.push({ kind: 'unreachable', id: scenario.id, steps: [] });
    }
    const unreachable = missed.map(({ id }) => id);
    const idle = [];
    for (const guarantee of suite.guarantees) {
        const answer = await holds(source, configOf(suite, guarantee.id, guarantee), guarantee.id);
        if (!answer.holds) missed.push({ kind: 'broken', id: guarantee.id, steps: answer.steps });
        else if (unreachable.includes(guarantee.exercised_by)) idle.push(guarantee.id);
    }
    return { missed, idle };
}

/** Every model a suite describes: the unchanged one first, then one per mutant. */
export function modelsOf(suite, source) {
    const proofs = suite.mutants.filter((mutant) => mutant.equivalent);
    return [
        { id: 'unchanged', source: withExpectations(source, suite, proofs), proofs },
        ...suite.mutants.map((mutant) => ({ ...mutant, source: withExpectations(mutate(source, mutant), suite) })),
    ];
}

/** A report per model: `ok`, and the verdict in words. */
export async function runSuite(suite, source) {
    const reports = [];
    const unproved = new Set();
    for (const model of modelsOf(suite, source)) {
        const { missed, idle } = await judge(model.source, suite);
        const report = { id: model.id, missed, idle, ok: false, verdict: '' };
        reports.push(report);
        const pass = (verdict) => Object.assign(report, { ok: true, verdict });
        if (model.proofs) {
            for (const mutant of model.proofs) {
                const id = proofOf(mutant);
                if (!(await holds(model.source, configOf(suite, id, {}), id)).holds) unproved.add(mutant.id);
            }
            if (missed.length > 0) report.verdict = 'the unchanged model misses an expectation';
            else pass('meets every expectation');
        } else if (model.equivalent) {
            if (missed.length > 0) report.verdict = 'called equivalent, but an expectation notices it';
            else if (unproved.has(model.id))
                report.verdict = 'called equivalent, but the edited definition differs in a state the model reaches';
            else pass(`equivalent. ${model.equivalent.because}`);
        } else if (missed.length === 0) {
            report.verdict =
                'survived: nothing notices it. Review whether an expectation is missing or it is equivalent';
        } else {
            const silent = list(model.breaks).filter((id) => !missed.some((miss) => miss.id === id));
            if (silent.length > 0) report.verdict = `noticed, but not by ${silent.join(', ')}`;
            else pass('noticed');
        }
    }
    return reports;
}

/** Reads a suite with its model and contract; `problems` is not empty when it cannot be run. */
export function readSuite(file, text = readFileSync(file, 'utf8')) {
    const document = parseDocument(text);
    if (document.errors.length > 0) return { problems: document.errors.map((e) => e.message) };
    const suite = document.toJS();
    const wrong = shapeProblems(suite);
    if (wrong.length > 0) return { problems: wrong };
    const beside = (name) => readFileSync(join(dirname(file), name), 'utf8');
    const source = beside(suite.module);
    const { errors, contract } = checkContract(
        beside(suite.contract),
        readerFor(join(dirname(file), suite.contract))
    );
    if (contract === null) return { problems: errors.map((e) => `${suite.contract}: ${e.message}`) };
    const rules = [...contract.guarantees, ...contract.scenarios].map(({ id }) => id);
    const outdated = suite.content !== hashOf(contract);
    return { suite, source, outdated, problems: problemsOf(suite, source, rules) };
}

function writeModels(dir, suite, source) {
    for (const { id, source: model, proofs = [] } of modelsOf(suite, source)) {
        mkdirSync(join(dir, id), { recursive: true });
        writeFileSync(join(dir, id, suite.module), model);
        const checks = [...suite.scenarios, ...suite.guarantees, ...proofs.map((mutant) => ({ id: proofOf(mutant) }))];
        for (const item of checks) writeFileSync(join(dir, id, `${item.id}.cfg`), configOf(suite, item.id, item));
    }
}

/** The command: prints through `print` and answers the exit code. */
export async function main(args, print = console.log) {
    const writes = args[0] === '--write';
    const dir = writes ? args[1] : undefined;
    const files = writes ? args.slice(2) : args;
    if (files.length === 0 || files.some((file) => file.startsWith('-'))) {
        print('usage: contract.sh mutants [--write <dir>] <mutants.yaml>...');
        return 2;
    }
    let found = false;
    for (const file of files) {
        let read;
        try {
            read = readSuite(file);
            if (read.problems.length === 0) modelsOf(read.suite, read.source);
        } catch (e) {
            read = { problems: [e instanceof Error ? e.message : `${e}`] };
        }
        if (read.problems.length > 0) {
            for (const problem of read.problems) print(`${file}: error: ${problem}`);
            return 2;
        }
        const { suite, source, outdated } = read;
        if (outdated) {
            found = true;
            print(
                `${file}: finding: ${suite.contract} changed since the expectations were written from it. Read them again`
            );
        }
        try {
            if (dir !== undefined) writeModels(dir, suite, source);
            for (const { id, ok, verdict, missed, idle } of await runSuite(suite, source)) {
                if (!ok) found = true;
                print(`${file}: ${id}: ${ok ? '' : 'finding: '}${verdict}`);
                for (const { kind, id: name, steps } of missed)
                    print(`  ${kind} ${name}${steps.length > 0 ? `: ${steps.join(' -> ')}` : ''}`);
                for (const name of idle) print(`  not exercised ${name}: it holds, but its scenario is unreachable`);
            }
        } catch (e) {
            print(`${file}: the checker failed: ${e instanceof Error ? e.message : e}`);
            return 3;
        }
    }
    return found ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
    process.exitCode = await main(process.argv.slice(2));
