#!/usr/bin/env node
// Asks Z3 whether the decision table of a requirements contract (specs/<name>/requirements.yaml) holds together.
//   node scripts/spec-solve.mjs <requirements.yaml>...
// Per actor that has actions: every permitted input has a row (gap), no two rows that share an input name different
// outcomes (conflict), every row has a permitted input (unreachable), no row allows what a guarantee forbids or
// leaves out what it demands (guarantee), and each scenario's outcome is one its row allows (scenario).
// An input is permitted unless an assumption `excludes` it. One row with several actions is a choice left open on
// purpose. `eventually`, `after` and `assumes` are about time, so they are not checked here.
// Exit: 0 proved, 1 a finding, 2 usage or not a valid contract, 3 the solver gave up or failed (never read as proved).
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { init } from 'z3-solver';
import { checkContract, readRepoFile } from './spec-requirements.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Work allowed per question. A count of solver steps, not a time, so a slow host gets the same answer. */
const RLIMIT = 10_000_000;

let solver;
/** One WASM instance per process: starting it is the slow part. */
const z3 = () => (solver ??= init());

/** The version that answers, as package.json spells it. */
export async function solverVersion() {
    const { Z3 } = await z3();
    const { major, minor, build_number } = Z3.get_version();
    return `${major}.${minor}.${build_number}`;
}

/** Ends the solver's threads, which would keep the process alive. */
export async function stopSolver() {
    if (!solver) return;
    // One that never started has no threads, and its failure was already reported by the question that met it.
    const started = await solver.catch(() => null);
    solver = undefined;
    started?.em.PThread.terminateAllThreads();
}

const listOf = (value) => (value === undefined ? [] : [value].flat());
/** A path as one shell word. */
const quoted = (path) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
const sameSet = (a, b) => new Set(a).symmetricDifference(new Set(b)).size === 0;
const showInput = (input) => Object.entries(input).map(([id, value]) => `${id}=${value}`).join(' ');

/**
 * @param {any} contract what `checkContract` returned for a contract without errors
 * @param {{ rlimit?: number }} [options]
 */
export async function solveContract(contract, { rlimit = RLIMIT } = {}) {
    const { Context } = await z3();
    const ctx = new Context('contract');
    const s = new ctx.Solver();
    s.set('rlimit', rlimit);

    // Each input is a number, the position of its value. That range is the domain, stated before any rule.
    const inputs = new Map(
        contract.inputs.map(({ id, values }) => [id, { term: ctx.Int.const(id), values: values ?? [true, false] }])
    );
    for (const { term, values } of inputs.values()) s.add(term.ge(0), term.lt(values.length));

    const holds = (when) =>
        ctx.And(
            ...Object.entries(when).map(([id, allowed]) => {
                const { term, values } = inputs.get(id);
                return ctx.Or(...listOf(allowed).map((value) => term.eq(values.indexOf(value))));
            })
        );
    // Every rule becomes a constraint under its own id, true exactly when its condition holds.
    const rule = new Map();
    const define = ({ id }, condition) => {
        rule.set(id, ctx.Bool.const(id));
        s.add(rule.get(id).eq(condition));
    };
    const exclusions = contract.assumptions.filter((a) => a.excludes);
    for (const a of exclusions) define(a, ctx.Not(holds(a.excludes)));
    for (const r of [...contract.guarantees, ...contract.scenarios, ...contract.decisions]) define(r, holds(r.when));

    const findings = [];
    const unknown = [];
    /** Whether an input satisfies all the constraints; 'unknown' is recorded and is neither yes nor no. */
    const ask = async (question, constraints) => {
        const answer = await s.check(...constraints);
        if (answer === 'unknown') unknown.push(`${question}: ${s.reasonUnknown()}`);
        return answer;
    };
    const permitted = exclusions.map(({ id }) => rule.get(id));
    /** The input the solver found, only what `rules` and the exclusions look at; all of it without rules. */
    const witness = (rules) => {
        const model = s.model();
        const read = new Set([...rules.map((r) => r.when), ...exclusions.map((a) => a.excludes)].flatMap(Object.keys));
        return Object.fromEntries(
            [...inputs]
                .filter(([id]) => rules.length === 0 || read.has(id))
                .map(([id, { term, values }]) => [id, values[Number(model.eval(term, true).toString())]])
        );
    };
    /** The exclusions that together rule `constraints` out, none of them spare; null when the solver gave up. */
    const blame = async (question, constraints) => {
        let kept = exclusions;
        for (const a of exclusions) {
            const fewer = kept.filter((other) => other !== a);
            const answer = await ask(question, [...constraints, ...fewer.map(({ id }) => rule.get(id))]);
            if (answer === 'unknown') return null;
            if (answer === 'unsat') kept = fewer;
        }
        return kept.map(({ id }) => id);
    };
    const find = (kind, rules, input, message) => findings.push({ kind, rules, input, message });

    const actors = [...new Set(contract.actions.map((action) => action.by))];
    const result = () => ({ findings, unknown });

    const domain = await ask('domain', permitted);
    if (domain === 'unsat') {
        const rules = await blame('domain', []);
        if (rules) find('domain', rules, null, `${rules.join(', ')} permit no input at all, so no rule was checked`);
    }
    if (domain !== 'sat') return result();

    const byId = new Map(contract.actions.map((action) => [action.id, action]));
    for (const actor of actors) {
        const rows = contract.decisions.filter((row) => row.by === actor);
        const ofActor = (ids) => listOf(ids).filter((id) => byId.get(id).by === actor);

        const uncovered = [...permitted, ...rows.map((row) => ctx.Not(rule.get(row.id)))];
        if ((await ask(`gap in the rows of the ${actor}`, uncovered)) === 'sat') {
            const input = witness(rows);
            // No row is at fault for a missing one: name those that miss this input by the fewest conditions.
            const misses = rows.map(
                ({ when }) => Object.entries(when).filter(([id, allowed]) => !listOf(allowed).includes(input[id])).length
            );
            const nearest = rows.filter((_, i) => misses[i] === Math.min(...misses)).map((row) => row.id);
            const says =
                rows.length === 0
                    ? `the ${actor} has actions but no row`
                    : `no row of the ${actor} covers this input; closest: ${nearest.join(', ')}`;
            find('gap', nearest, input, says);
        }

        for (const [i, row] of rows.entries()) {
            const then = listOf(row.then);
            const own = [...permitted, rule.get(row.id)];

            const reach = await ask(`${row.id} is reachable`, own);
            if (reach === 'unsat') {
                const rules = await blame(`${row.id} is reachable`, [rule.get(row.id)]);
                if (rules)
                    find('unreachable', [row.id, ...rules], null, `${rules.join(', ')} rule out every input of ${row.id}`);
            }
            if (reach !== 'sat') continue;

            for (const other of rows.slice(i + 1)) {
                if (sameSet(then, listOf(other.then))) continue;
                if ((await ask(`${row.id} against ${other.id}`, [...own, rule.get(other.id)])) !== 'sat') continue;
                const says = `${row.id} says ${then.join(' or ')}, ${other.id} says ${listOf(other.then).join(' or ')}`;
                find('conflict', [row.id, other.id], witness([row, other]), says);
            }

            for (const g of contract.guarantees) {
                const demanded = ofActor(g.must);
                const wrong = then.filter(
                    (id) => listOf(g.must_not).includes(id) || (demanded.length > 0 && !demanded.includes(id))
                );
                if (wrong.length === 0) continue;
                if ((await ask(`${row.id} against ${g.id}`, [...own, rule.get(g.id)])) !== 'sat') continue;
                const says = `${row.id} allows ${wrong.join(' or ')}, which ${g.id} does not`;
                find('guarantee', [row.id, g.id], witness([row, g]), says);
            }

            for (const scenario of contract.scenarios) {
                const denied = ofActor(scenario.then).filter((id) => !then.includes(id));
                if (denied.length === 0) continue;
                if ((await ask(`${row.id} against ${scenario.id}`, [...own, rule.get(scenario.id)])) !== 'sat') continue;
                const says = `${scenario.id} expects ${denied.join(' and ')}, ${row.id} says ${then.join(' or ')}`;
                find('scenario', [row.id, scenario.id], witness([row, scenario]), says);
            }
        }
    }
    return result();
}

/** The command: prints through `print` and answers the exit code. */
export async function main(files, print = console.log, options = {}) {
    if (files.length === 0) {
        print('usage: node scripts/spec-solve.mjs <requirements.yaml>...');
        return 2;
    }
    const codes = new Set();
    for (const file of files) {
        let text;
        try {
            text = readFileSync(file, 'utf8');
        } catch (e) {
            print(`${file}: error: ${e instanceof Error ? e.message : e}`);
            codes.add(2);
            continue;
        }
        const { errors, contract } = checkContract(text, readRepoFile);
        if (!contract) {
            for (const { line, col, message } of errors) print(`${file}:${line}:${col}: error: ${message}`);
            codes.add(2);
            continue;
        }
        const { findings, unknown } = await solveContract(contract, options).catch((e) => ({
            findings: [],
            unknown: [`the solver failed: ${e instanceof Error ? e.message : e}`],
        }));
        const about = `${file}: ${contract.id} revision ${contract.revision}`;
        for (const { kind, rules, input, message } of findings) {
            print(`${file}: ${[kind, rules.join(', '), message].filter(Boolean).join(': ')}`);
            if (input) print(`  input: ${showInput(input)}`);
        }
        for (const question of unknown) print(`${file}: unknown: ${question}`);
        if (findings.length > 0) codes.add(1);
        else if (unknown.length > 0) codes.add(3);
        else print(`${about} has no gap, no conflict and no unreachable row (Z3 ${await solverVersion()})`);
        if (findings.length + unknown.length > 0)
            print(`  replay: node scripts/spec-solve.mjs ${quoted(relative(ROOT, realpathSync(file)))}`);
    }
    // What was not read outranks what was found, and a finding outranks a question left unanswered.
    return [2, 1, 3].find((code) => codes.has(code)) ?? 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = await main(process.argv.slice(2)).finally(stopSolver);
}
