#!/usr/bin/env node
// Collects what the spec tools say about each rule of a requirements contract, before an agent is sent to implement it.
//   sh contract.sh evidence [--enforce] [--require R1,R7] [--save <file> | --reuse <file>] [--brief <file>]
//       [--timeout <seconds>] <requirements.yaml>
// Per rule: the outcome of each check with its bounds, assumptions, tool version and witness. Outcomes:
//   proved       every input or play of the check's own model was covered
//   bounded      no violation within the stated bounds, which is not a proof
//   violated     a counterexample, shown
//   unsupported  the check cannot answer this rule
//   timeout      the check ran out of time or solver steps
//   failed       the check broke
//   stale        --reuse: the contract, a model or a tool changed since the evidence was collected
// Only proved and bounded satisfy a rule. Advisory by default: what is unresolved is printed and the exit is 0.
// --enforce exits 1 on it and writes no brief; it runs the checks itself, so it takes no --reuse.
// --brief writes the text to hand the agent, bound to the content hash.
// A repository adds checks of its own in `checks.mjs` beside the contract; it is code, and it is run. It exports
//   default { '<check>': { tool, inputs: [<files beside it>], rules: (rule) => boolean, run: (contract, file) => results } }
// with a result { requirement, outcome, bounds?, detail? } for each rule that `rules` accepts.
// Exit: 0 ready, or advisory; 1 blocked (--enforce); 2 usage or an invalid contract.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approvalOf, checkContract, commandFor, hashOf, quoted, readerFor, rootOf } from './spec-requirements.mjs';

const SELF = fileURLToPath(import.meta.url);
const OWN_CHECKS = 'checks.mjs';
const FORMAT = 1;
const TIMEOUT_S = 300;
const GOOD = ['proved', 'bounded'];
const OUTCOMES = [...GOOD, 'violated', 'unsupported', 'timeout', 'failed', 'stale'];
/** The table as a whole: a gap or a conflict belongs to no single rule. */
const TABLE = 'table';

const list = (value) => (value === undefined ? [] : [value].flat());
/** The version of a package as node finds it from here. */
function versionOf(name, dir = dirname(SELF)) {
    const file = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')).version;
    if (dirname(dir) === dir) throw new Error(`${name} is not installed`);
    return versionOf(name, dirname(dir));
}
const isTimed = (rule) => rule.eventually !== undefined;

/** What the solver's answer means for each rule. The table is all it sees, so there an answer is a proof. */
export function readSolver(contract, { findings, unknown }) {
    const show = ({ kind, rules, input, message }) =>
        [`${kind} ${rules.join(', ')}: ${message}`, input && JSON.stringify(input)].filter(Boolean).join(' ');
    const ids = contract.guarantees.map(({ id }) => id);
    const about = (id) => findings.filter(({ kind, rules }) => kind === 'guarantee' && rules.includes(id));
    // An empty domain stops the solver before it asks about any rule.
    const domain = findings.find(({ kind }) => kind === 'domain');
    const answer = (requirement, found) => {
        if (found.length > 0) return { requirement, outcome: 'violated', detail: found.map(show).join('; ') };
        if (domain) return { requirement, outcome: 'failed', detail: `never asked: ${show(domain)}` };
        if (unknown.length > 0) return { requirement, outcome: 'timeout', detail: `the solver gave up: ${unknown[0]}` };
        return { requirement, outcome: 'proved', bounds: 'every input of the decision table' };
    };
    const shared = findings.filter(({ kind, rules }) => kind !== 'guarantee' || !rules.some((id) => ids.includes(id)));
    return [
        answer(TABLE, shared),
        ...contract.guarantees.map((rule) => {
            const result = answer(rule.id, about(rule.id));
            // Even where the table keeps the rest of the rule, its `eventually` is still open.
            if (!isTimed(rule) || result.outcome !== 'proved') return result;
            return { requirement: rule.id, outcome: 'unsupported', detail: 'the table says nothing about time' };
        }),
    ];
}

/** Z3 on the decision table. */
async function solverCheck(contract) {
    const { solveContract, stopSolver } = await import('./spec-solve.mjs');
    return readSolver(contract, await solveContract(contract).finally(stopSolver));
}

/** What the reports of a mutant suite mean for each rule: the unchanged model first, then its mutants. */
export function readModel(contract, suite, [unchanged, ...mutants]) {
    const bounds = Object.entries(suite.constants)
        .map(([name, value]) => `${name} = ${value}`)
        .join(', ');
    const weak = mutants.filter((mutant) => !mutant.ok);
    const say = ({ kind, id, steps }) => [`${kind} ${id}`, steps.join(' -> ')].filter(Boolean).join(': ');
    return contract.guarantees.map(({ id }) => {
        const speaks = (item) => list(item.from).some((from) => from === id || from.startsWith(`${id}.`));
        const mine = [...suite.guarantees, ...suite.scenarios].filter(speaks).map((item) => item.id);
        const left = suite.left_out
            .filter(speaks)
            .map((item) => `not covered, ${list(item.from).join(', ')}: ${item.because}`);
        const missed = unchanged.missed.filter((miss) => mine.includes(miss.id));
        if (missed.length > 0)
            return { requirement: id, outcome: 'violated', detail: missed.map(say).join('; '), bounds };
        if (!suite.guarantees.some((item) => list(item.from).includes(id)))
            return {
                requirement: id,
                outcome: 'unsupported',
                detail: left.join('; ') || 'the model has no check of this rule',
            };
        const idle = unchanged.idle.filter((name) => mine.includes(name));
        if (idle.length > 0)
            return {
                requirement: id,
                outcome: 'failed',
                detail: `it holds with nothing to protect: ${idle.join(', ')}`,
            };
        if (weak.length > 0) {
            const detail = `the expectations are too weak: ${weak.map((m) => `${m.id} ${m.verdict}`).join('; ')}`;
            return { requirement: id, outcome: 'failed', detail };
        }
        return { requirement: id, outcome: 'bounded', bounds, ...(left.length > 0 ? { detail: left.join('; ') } : {}) };
    });
}

/** The TLA+ model against the expectations of the mutant suite, and the suite itself. */
async function modelCheck(contract, file) {
    const { readSuite, runSuite } = await import('./spec-mutants.mjs');
    const { suite, source, problems } = readSuite(join(dirname(realpathSync(file)), 'mutants.yaml'));
    if (problems.length > 0) throw new Error(problems.join('; '));
    if (suite.contract !== basename(file))
        throw new Error(`mutants.yaml is about ${suite.contract}, not ${basename(file)}`);
    if (suite.module !== basename(suite.module))
        throw new Error(`mutants.yaml names a model elsewhere: ${suite.module}`);
    // A reworded rule keeps its id, so the id alone would credit the new wording with a check of the old one.
    if (suite.content !== hashOf(contract))
        throw new Error('the contract changed since the expectations in mutants.yaml were written from it');
    return readModel(contract, suite, await runSuite(suite, source));
}

/** Each check: the package it runs on, which contracts it is for, and which rules it speaks of. */
const CHECKS = {
    'decision table': { npm: 'z3-solver', run: solverCheck, for: () => true, rules: () => true },
    'state model': {
        npm: 'tla',
        run: modelCheck,
        for: (_, dir) => existsSync(join(dir, 'mutants.yaml')),
        rules: () => true,
    },
};

/** The checks a repository keeps beside the contract. This runs its code, so only a child process with a timeout does it. */
async function loadOwn(contract, file) {
    const dir = dirname(realpathSync(file));
    const path = join(dir, OWN_CHECKS);
    const own = (await import(pathToFileURL(path).href)).default;
    if (own === null || typeof own !== 'object') throw new Error('it exports no checks');
    for (const [name, { tool, inputs, rules, run }] of Object.entries(own)) {
        if (CHECKS[name]) throw new Error(`${name} is a check of the toolkit`);
        if (!tool || !Array.isArray(inputs) || typeof rules !== 'function' || typeof run !== 'function')
            throw new Error(`${name} needs tool, inputs, rules and run`);
        for (const input of inputs)
            if (!existsSync(resolve(dir, input))) throw new Error(`${name} rests on ${input}, which is missing`);
    }
    return Object.fromEntries(
        Object.entries(own).map(([name, check]) => [
            name,
            { ...check, speaksOf: contract.guarantees.filter((rule) => check.rules(rule)).map(({ id }) => id) },
        ])
    );
}

/** The checks for a contract: the shipped ones, and what those beside it say of themselves within the timeout. */
export function checksFor(contract, file, timeoutS = TIMEOUT_S) {
    const dir = dirname(realpathSync(file));
    const shipped = Object.entries(CHECKS).filter(([, check]) => check.for(contract, dir));
    if (!existsSync(join(dir, OWN_CHECKS))) return Object.fromEntries(shipped);
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [SELF, '--describe', file], {
        encoding: 'utf8',
        timeout: timeoutS * 1000,
        killSignal: 'SIGKILL',
    });
    if (error && 'code' in error && error.code === 'ETIMEDOUT')
        throw new Error(`${OWN_CHECKS} did not load in ${timeoutS} s`);
    if (status !== 0) throw new Error(`${OWN_CHECKS}: ${stderr.trim().split('\n').at(-1) || `exit ${status}`}`);
    // The last line, since the file may print while it loads.
    const own = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
    return Object.fromEntries([
        ...shipped,
        ...own
            .filter(({ speaksOf }) => speaksOf.length > 0)
            .map(({ name, tool, inputs, speaksOf }) => [
                name,
                { tool, inputs, rules: ({ id }) => speaksOf.includes(id) },
            ]),
    ]);
}

const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * Runs a node child without blocking this process: a check can take a minute, and a caller that shares an event loop
 * with its own timers and message channels (a test runner's worker) must get turns back while it waits. Answers what
 * `spawnSync` does: the status (null when killed or when the output passed MAX_OUTPUT), both streams, and whether
 * the timeout killed it.
 */
function runNode(command, timeoutS) {
    return new Promise((done) => {
        const child = spawn(process.execPath, command, { stdio: ['ignore', 'pipe', 'pipe'] });
        const out = { stdout: '', stderr: '' };
        let size = 0;
        let timedOut = false;
        let overflowed = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutS * 1000);
        for (const name of ['stdout', 'stderr']) {
            child[name].setEncoding('utf8');
            child[name].on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_OUTPUT && !overflowed) {
                    overflowed = true;
                    child.kill('SIGKILL');
                }
                out[name] += chunk;
            });
        }
        const finish = (status) => {
            clearTimeout(timer);
            done({ status: overflowed ? null : status, timedOut, ...out });
        };
        child.on('error', (error) => {
            out.stderr += `${error.message}\n`;
            finish(null);
        });
        child.on('close', finish);
    });
}

/** Runs one check in a process of its own, because a search cannot be interrupted from inside. */
export async function collect(
    [name, { npm, tool, rules }],
    contract,
    file,
    timeoutS,
    command = [SELF, '--check', name, file]
) {
    const by = { check: name, tool: npm ? `${npm} ${versionOf(npm)}` : tool };
    const all = [
        ...(name === 'decision table' ? [TABLE] : []),
        ...contract.guarantees.filter(rules).map(({ id }) => id),
    ];
    const { status, stdout, stderr, timedOut } = await runNode(command, timeoutS);
    const every = (outcome, detail) => all.map((requirement) => ({ ...by, requirement, outcome, detail }));
    if (timedOut) return every('timeout', `no answer in ${timeoutS} s`);
    let results;
    try {
        results = JSON.parse(stdout);
    } catch {
        results = undefined;
    }
    if (status !== 0 || !Array.isArray(results))
        return every('failed', stderr.trim().split('\n').at(-1) || `exit ${status}`);
    const known = (item) => all.includes(item.requirement) && OUTCOMES.includes(item.outcome);
    const answered = results.filter(known).map((item) => ({ ...by, ...item }));
    const silent = all.filter((id) => !answered.some((item) => item.requirement === id));
    return [
        ...answered,
        ...every('failed', 'the check said nothing').filter((item) => silent.includes(item.requirement)),
    ];
}

/** What the evidence rests on besides the contract: the models beside it, the tools and their versions. */
function inputsOf(file, checks) {
    const dir = dirname(realpathSync(file));
    const root = rootOf(file);
    const own = Object.values(checks).flatMap(({ inputs }) => list(inputs));
    const tools = dirname(SELF);
    const files = [
        ...readdirSync(dir)
            .filter((name) => /\.tla$|^mutants\.yaml$/.test(name))
            .map((name) => join(dir, name)),
        ...(existsSync(join(dir, OWN_CHECKS)) ? [OWN_CHECKS, ...own] : []).map((name) => resolve(dir, name)),
    ];
    const scripts = readdirSync(tools).filter((name) => /^spec-\w+\.mjs$/.test(name));
    const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
    const packages = ['yaml', ...Object.values(CHECKS).map(({ npm }) => npm)];
    return Object.fromEntries([
        ...files.sort().map((path) => [relative(root, path), hash(path)]),
        ...scripts.sort().map((name) => [name, hash(join(tools, name))]),
        ...packages.map((name) => [name, versionOf(name)]),
        ['node', process.version],
    ]);
}

async function collectAll(checks, contract, file, timeoutS) {
    const results = [];
    for (const check of checks) results.push(...(await collect(check, contract, file, timeoutS)));
    return results;
}

/** Fresh evidence for a valid contract. The checks run one after another, so a run loads the machine as before. */
async function gather(contract, file, timeoutS, checks) {
    const root = rootOf(file);
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    const head = git('rev-parse', 'HEAD');
    const dirty = git('status', '--porcelain').stdout?.trim() ? '-dirty' : '';
    return {
        format: FORMAT,
        contract: {
            path: relative(root, realpathSync(file)),
            id: contract.id,
            revision: contract.revision,
            content: hashOf(contract),
        },
        commit: head.status === 0 ? `${head.stdout.trim()}${dirty}` : null,
        inputs: inputsOf(file, checks),
        results: await collectAll(Object.entries(checks), contract, file, timeoutS),
    };
}

/** Saved evidence as it counts now: all of it is stale when anything it rests on changed. */
export function refresh(evidence, contract, inputs) {
    const names = new Set([...Object.keys(evidence.inputs), ...Object.keys(inputs)]);
    const moved = [...names].filter((name) => evidence.inputs[name] !== inputs[name]);
    if (evidence.contract.id !== contract.id || evidence.contract.content !== hashOf(contract))
        moved.unshift('the contract');
    if (moved.length === 0) return evidence;
    const detail = `changed since: ${moved.join(', ')}`;
    return { ...evidence, results: evidence.results.map((item) => ({ ...item, outcome: 'stale', detail })) };
}

/** Why an implementation should not start yet; empty when nothing is unresolved. `required` are rule ids. */
export function blockersOf(contract, evidence, required) {
    const blockers = [];
    const approval = approvalOf(contract);
    if (approval !== 'approved')
        blockers.push(
            approval === 'changed'
                ? 'the contract changed after its approval'
                : 'the owner has not approved the contract'
        );
    for (const { id, question, decided } of contract.unknowns)
        if (!decided) blockers.push(`${id} is not decided: ${question}`);
    for (const id of [TABLE, ...required]) {
        const results = evidence.results.filter((item) => item.requirement === id);
        const bad = results.filter((item) => ![...GOOD, 'unsupported'].includes(item.outcome));
        for (const { check, outcome, detail } of bad) blockers.push(`${id}: ${check} ${outcome}: ${detail}`);
        if (bad.length === 0 && !results.some((item) => GOOD.includes(item.outcome)))
            blockers.push(`${id}: no check supports it`);
    }
    return blockers;
}

const titleOf = ({ id, revision }) => `${id} revision ${revision}`;

function show(contract, evidence, print) {
    const rules = new Map(contract.guarantees.map((rule) => [rule.id, rule]));
    for (const id of [TABLE, ...rules.keys()]) {
        const rule = rules.get(id);
        print(
            `${id}: ${rule ? rule.statement.trim() : 'Every input has a row, and no two rows or scenarios disagree.'}`
        );
        if (rule?.assumes) print(`  assumes ${list(rule.assumes).join(', ')}`);
        for (const { check, tool, outcome, bounds, detail } of evidence.results.filter(
            (item) => item.requirement === id
        ))
            print(`  ${outcome}: ${check} (${tool})${bounds ? `, ${bounds}` : ''}${detail ? `. ${detail}` : ''}`);
    }
}

/** What an implementation agent is given: the approved text, and how to notice that it moved. */
function briefOf(contract, file, evidence, blockers, waived) {
    // From the contract itself: saved evidence may name an older one.
    const root = rootOf(file);
    const path = quoted(relative(root, realpathSync(file)));
    const content = hashOf(contract);
    const outcome = (id) =>
        evidence.results
            .filter((item) => item.requirement === id)
            .map(({ outcome: said, check, bounds, detail }) => {
                const why = [bounds, detail].filter(Boolean).join('. ');
                return `${said} by ${check}${why ? ` (${why})` : ''}`;
            })
            .join('; ');
    return [
        `## Requirements contract: ${titleOf(contract)}`,
        '',
        `Implement what \`${path}\` says. Content: \`${content}\`.`,
        `Before you start and before you finish, run \`${commandFor('check', root)} ${path}\`. If it does not print that`,
        'content hash, stop and report it: this brief is out of date. If the command is not there, run `contract.sh check`',
        'from https://github.com/Bellows-AI/dev-toolkit instead. If you cannot run it at all, stop and report that: the',
        '`approval` line alone does not show an edit. Do not edit the contract, its approval, its models or its checks.',
        'If a rule is wrong or a case is missing, stop and ask.',
        '',
        ...(blockers.length > 0 ? ['NOT READY, sent as advice only:', ...blockers.map((line) => `- ${line}`), ''] : []),
        ...(waived.length > 0
            ? ['Unresolved, and left out of what had to be checked:', ...waived.map((line) => `- ${line}`), '']
            : []),
        'Rules:',
        ...contract.guarantees.flatMap((rule) => [
            `- ${rule.id}: ${rule.statement.trim()}`,
            ...(rule.assumes ? [`  - assumes ${list(rule.assumes).join(', ')}`] : []),
            `  - ${outcome(rule.id)}`,
        ]),
        '',
        'Assumed, not checked:',
        ...contract.assumptions.map(({ id, statement }) => `- ${id}: ${statement.trim()}`),
        '',
        'The checks are about the contract and its models. They say nothing about your code: write tests for the rules.',
        '',
    ].join('\n');
}

const USAGE =
    'usage: contract.sh evidence [--enforce] [--require R1,R7] [--save <file>] [--brief <file>] [--timeout <seconds>] [--reuse <file>] <requirements.yaml> (--reuse takes neither --enforce nor --save)';

/** The options, or null when they make no sense. */
function optionsOf(args) {
    const options = { enforce: false, files: [] };
    const valued = ['require', 'save', 'reuse', 'brief', 'timeout'];
    for (let i = 0; i < args.length; i += 1) {
        const name = args[i].replace(/^--/, '');
        if (args[i] === '--enforce') options.enforce = true;
        else if (args[i].startsWith('--') && valued.includes(name) && args[i + 1] && !args[i + 1].startsWith('--')) {
            i += 1;
            options[name] = args[i];
        } else if (args[i].startsWith('-')) return null;
        else options.files.push(args[i]);
    }
    const seconds = Number(options.timeout ?? TIMEOUT_S);
    if (options.files.length !== 1 || !(seconds > 0) || (options.save && options.reuse)) return null;
    // Saved evidence is a file anyone can write, so it never opens the gate.
    if (options.enforce && options.reuse) return null;
    return { ...options, file: options.files[0], seconds };
}

/** Saved evidence, or null when the file holds none. */
function readEvidence(file) {
    try {
        const evidence = JSON.parse(readFileSync(file, 'utf8'));
        const whole =
            evidence?.format === FORMAT && evidence.contract && evidence.inputs && Array.isArray(evidence.results);
        return whole ? evidence : null;
    } catch {
        return null;
    }
}

/** The command: prints through `print` and answers the exit code. */
export async function main(args, print = console.log) {
    const options = optionsOf(args);
    if (options === null) {
        print(USAGE);
        return 2;
    }
    const { file, enforce, seconds } = options;
    // A brief of an earlier run must not outlive a refusal.
    if (options.brief) rmSync(options.brief, { force: true });
    let text;
    let checked;
    try {
        text = readFileSync(file, 'utf8');
        checked = checkContract(text, readerFor(file));
    } catch (e) {
        print(`${file}: cannot be read: ${e instanceof Error ? e.message : e}`);
        return 2;
    }
    const { contract, errors } = checked;
    if (contract === null) {
        for (const { line, col, message } of errors) print(`${file}:${line}:${col}: error: ${message}`);
        return 2;
    }
    const rules = contract.guarantees.map(({ id }) => id);
    const required = options.require === undefined ? rules : options.require.split(',');
    const strangers = required.filter((id) => !rules.includes(id));
    if (strangers.length > 0) {
        print(`${file}: --require names no rule: ${strangers.join(', ')}`);
        return 2;
    }

    let checks;
    try {
        checks = checksFor(contract, file, seconds);
    } catch (e) {
        print(`${file}: its own checks cannot be read: ${e instanceof Error ? e.message : e}`);
        return 2;
    }

    let evidence;
    if (options.reuse) {
        const saved = readEvidence(options.reuse);
        if (saved === null) {
            print(`${options.reuse}: is not evidence this script saved`);
            return 2;
        }
        evidence = refresh(saved, contract, inputsOf(file, checks));
    } else {
        evidence = await gather(contract, file, seconds, checks);
        // The checks read the files again, so an edit under way would be credited to what was read first.
        if (readFileSync(file, 'utf8') !== text) {
            print(`${file}: changed while the checks ran`);
            return 2;
        }
        evidence = refresh(evidence, contract, inputsOf(file, checks));
    }
    if (options.save) writeFileSync(options.save, `${JSON.stringify(evidence, null, 2)}\n`);

    print(`${titleOf(contract)}, ${hashOf(contract)}, commit ${evidence.commit ?? 'unknown'}`);
    show(contract, evidence, print);
    const blockers = blockersOf(contract, evidence, required);
    const waived = blockersOf(contract, evidence, rules).filter((blocker) => !blockers.includes(blocker));
    for (const blocker of blockers) print(`${enforce ? 'blocked' : 'unresolved'}: ${blocker}`);
    for (const blocker of waived) print(`not required: ${blocker}`);
    if (blockers.length > 0 && enforce) return 1;
    if (options.brief) writeFileSync(options.brief, briefOf(contract, file, evidence, blockers, waived));
    print(blockers.length > 0 ? 'advice only: nothing is blocked without --enforce' : 'ready');
    return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === SELF) {
    const mode = process.argv[2];
    if (mode === '--check' || mode === '--describe') {
        const file = process.argv.at(-1);
        try {
            const { contract } = checkContract(readFileSync(file, 'utf8'), readerFor(file));
            if (mode === '--describe') {
                const own = Object.entries(await loadOwn(contract, file));
                const said = own.map(([name, { tool, inputs, speaksOf }]) => ({ name, tool, inputs, speaksOf }));
                console.log(JSON.stringify(said));
            } else {
                const name = process.argv[3];
                const check = CHECKS[name] ?? (await loadOwn(contract, file))[name];
                console.log(JSON.stringify(await check.run(contract, file)));
            }
        } catch (e) {
            // One line: the parent shows the last one as the reason.
            console.error(`${e instanceof Error ? e.message : e}`.replace(/\s+/g, ' '));
            process.exitCode = 1;
        }
        // What a check of the repository's own left open must not keep this alive.
        process.stdout.write('', () => process.exit());
    } else process.exitCode = await main(process.argv.slice(2));
}
