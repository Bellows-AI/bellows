/**
 * `spec-evidence.mjs`: what the tools say about each rule before an agent is dispatched, and the opt-in gate.
 * A timeout, a broken check, stale evidence or an unsupported rule must never read as support.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// These tests block on `spawnSync`, and vitest starts the next one without returning to the event loop. Past 60 s of
// that, its worker times out on its own messages and fails a green run ("Timeout calling onTaskUpdate").
afterEach(() => new Promise<void>((resolve) => void setImmediate(resolve)));

const load = async (script: string): Promise<unknown> =>
    await import(
        /* @vite-ignore */ new URL(`../../plugins/dev-toolkit/skills/spec-contract/scripts/${script}`, import.meta.url)
            .href
    );

type Result = { requirement: string; check: string; tool: string; outcome: string; bounds?: string; detail?: string };
type Evidence = {
    contract: { id: string; revision: number; content: string };
    inputs: Record<string, string>;
    results: Result[];
};
type Contract = { guarantees: { id: string }[]; unknowns: { decided?: string }[] } & Record<string, unknown>;

type Finding = { kind: string; rules: string[]; input: object | null; message: string };
type Model = {
    ok: boolean;
    id: string;
    verdict: string;
    missed: { kind: string; id: string; steps: string[] }[];
    idle: string[];
};
type Suite = Record<'guarantees' | 'scenarios' | 'left_out', { id?: string; from: string; because?: string }[]> & {
    constants: Record<string, unknown>;
};

const { blockersOf, checksFor, collect, main, readModel, readSolver, refresh } = (await load('spec-evidence.mjs')) as {
    blockersOf: (contract: Contract, evidence: Evidence, required: string[]) => string[];
    checksFor: (contract: Contract, file: string) => Record<string, object>;
    collect: (
        check: [string, object],
        contract: Contract,
        file: string,
        seconds: number,
        command?: string[]
    ) => Promise<Result[]>;
    main: (args: string[], print: (line: string) => void) => Promise<number>;
    readModel: (contract: Contract, suite: Suite, reports: Model[]) => Result[];
    readSolver: (contract: Contract, answer: { findings: Finding[]; unknown: string[] }) => Result[];
    refresh: (evidence: Evidence, contract: Contract, inputs: Record<string, string>) => Evidence;
};
const { checkContract, hashOf, readerFor } = (await load('spec-requirements.mjs')) as {
    checkContract: (text: string, read: (path: string) => string | null) => { contract: Contract | null };
    hashOf: (contract: Contract) => string;
    readerFor: (contractFile: string) => (path: string) => string | null;
};
/** Reads what a contract of this repository cites. */
const readRepoFile = readerFor(fileURLToPath(import.meta.url));

const VOLUME = fileURLToPath(new URL('../../specs/task-volume/requirements.yaml', import.meta.url));
const CHECKS = new URL('../../specs/task-volume/checks.mjs', import.meta.url).href;
const TEXT = readFileSync(VOLUME, 'utf8');
const RUN_MS = 120_000;

const parsed = (text: string): Contract => {
    const { contract } = checkContract(text, readRepoFile);
    if (!contract) throw new Error('not a valid contract');
    return contract;
};
const CONTRACT = parsed(TEXT);
const RULES = CONTRACT.guarantees.map(({ id }) => id);
const edited = (from: string, to: string, text = TEXT) => {
    expect(text).toContain(from);
    return text.replace(from, to);
};
/** The contract as its owner would approve it. */
const approved = (text: string) => text.replace(/^approval: .*$/m, `approval: ${hashOf(parsed(text))}`);

const run = async (args: string[]) => {
    const lines: string[] = [];
    const code = await main(args, (line) => lines.push(line));
    return { code, text: lines.join('\n') };
};
/** The contract in a directory with its own check but no state model, so a run takes seconds. */
const alone = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'spec-evidence-'));
    writeFileSync(join(dir, 'requirements.yaml'), text);
    writeFileSync(join(dir, 'checks.mjs'), `export { default } from '${CHECKS}';`);
    return { file: join(dir, 'requirements.yaml'), brief: join(dir, 'brief.md'), saved: join(dir, 'evidence.json') };
};
const evidenceWith = (change: (result: Result) => Partial<Result>): Evidence => ({
    contract: { id: `${CONTRACT.id}`, revision: 4, content: hashOf(CONTRACT) },
    inputs: { tool: '1' },
    results: ['table', ...RULES].map((requirement) => {
        const result = { requirement, check: 'c', tool: 't', outcome: 'proved' };
        return { ...result, ...change(result) };
    }),
});

describe('the gate, --enforce', () => {
    it(
        'lets an approved contract through and hands the agent its revision, content and assumptions',
        async () => {
            const { file, brief } = alone(TEXT);
            const { code, text } = await run(['--enforce', '--brief', brief, file]);
            expect(text).toMatch(/ready$/);
            expect(code).toBe(0);
            const handed = readFileSync(brief, 'utf8');
            expect(handed).toContain(`task-volume-ownership revision ${CONTRACT.revision}`);
            expect(handed).toContain(hashOf(CONTRACT));
            expect(handed).toContain('- A3: Each request the reaper keeps making');
            expect(handed).not.toContain('NOT READY');
            expect(handed).toContain('If you cannot run it at all, stop');
        },
        RUN_MS
    );

    it(
        'blocks a contract edited after its approval, and leaves no brief behind',
        async () => {
            const { file, brief } = alone(edited('A reaper keeps running its rounds.', 'A reaper runs once.'));
            writeFileSync(brief, 'an older brief');
            const { code, text } = await run(['--enforce', '--brief', brief, file]);
            expect(code).toBe(1);
            expect(text).toContain('blocked: the contract changed after its approval');
            expect(existsSync(brief)).toBe(false);
        },
        RUN_MS
    );

    it(
        'blocks a rule the table breaks, though the owner approved it, and shows the input',
        async () => {
            const broken = approved(
                edited(
                    'volume.state: [adopted, deleting] }\n    then: reject_delete',
                    'volume.state: [adopted, deleting] }\n    then: accept_delete'
                )
            );
            const { code, text } = await run(['--enforce', alone(broken).file]);
            expect(code).toBe(1);
            expect(text).toMatch(/blocked: R1: decision table violated: guarantee D2, R1.*"volume.state":"adopted"/);
        },
        RUN_MS
    );

    it(
        'only advises without the flag, and marks the brief',
        async () => {
            const { file, brief } = alone(edited('review: approved', 'review: pending'));
            const { code, text } = await run(['--brief', brief, file]);
            expect(code).toBe(0);
            expect(text).toContain('unresolved: the owner has not approved the contract');
            expect(readFileSync(brief, 'utf8')).toContain('NOT READY');
        },
        RUN_MS
    );
});

describe('what counts as support', () => {
    const blockers = (change: (result: Result) => Partial<Result>, required = RULES) =>
        blockersOf(CONTRACT, evidenceWith(change), required);
    const onR1 = (outcome: string) => (r: Result) => (r.requirement === 'R1' ? { outcome, detail: 'why' } : {});

    it('takes a proof or a bounded search', () => {
        expect(blockers(() => ({}))).toEqual([]);
        expect(blockers(onR1('bounded'))).toEqual([]);
    });

    it.each(['violated', 'timeout', 'failed', 'stale'])('never takes %s', (outcome) => {
        expect(blockers(onR1(outcome))).toEqual([`R1: c ${outcome}: why`]);
        expect(blockers(onR1(outcome), ['R2'])).toEqual([]);
    });

    it('never takes an unsupported rule, or one no check speaks of', () => {
        expect(blockers(onR1('unsupported'))).toEqual(['R1: no check supports it']);
        const silent = evidenceWith(() => ({}));
        silent.results = silent.results.filter(({ requirement }) => requirement !== 'table');
        expect(blockersOf(CONTRACT, silent, RULES)).toEqual(['table: no check supports it']);
    });

    it('keeps a question open until the owner decides it', () => {
        const open = { ...CONTRACT, unknowns: [{ id: 'U9', question: 'Which?' }] };
        expect(
            blockersOf(
                open as Contract,
                evidenceWith(() => ({})),
                RULES
            )
        ).toContain('U9 is not decided: Which?');
    });

    it('makes every result stale when the contract, a model or a tool changed', () => {
        const evidence = evidenceWith(() => ({}));
        expect(refresh(evidence, CONTRACT, { tool: '1' })).toBe(evidence);
        for (const [contract, inputs, moved] of [
            [CONTRACT, { tool: '2' }, 'tool'],
            [CONTRACT, { tool: '1', 'New.tla': 'x' }, 'New.tla'],
            [{ ...CONTRACT, scope: 'Else.' }, { tool: '1' }, 'the contract'],
        ] as [Contract, Record<string, string>, string][]) {
            const { results } = refresh(evidence, contract, inputs);
            expect(new Set(results.map((r) => `${r.outcome} ${r.detail}`))).toEqual(
                new Set([`stale changed since: ${moved}`])
            );
        }
    });
});

describe('what the tools said', () => {
    const said = (results: Result[]) => Object.fromEntries(results.map((r) => [r.requirement, r.outcome]));
    const solved = (findings: Finding[], unknown: string[] = [], contract = CONTRACT) =>
        said(readSolver(contract, { findings, unknown }));
    const finding = (kind: string, ...rules: string[]) => ({ kind, rules, input: null, message: 'm' });

    it.each(['gap', 'conflict', 'unreachable', 'scenario'])('holds a %s against the table', (kind) => {
        expect(solved([finding(kind, 'D1', 'D2')])).toMatchObject({ table: 'violated', R1: 'proved' });
    });

    it('keeps a finding against a rule that also speaks of time', () => {
        expect(solved([])).toMatchObject({ R7: 'unsupported' });
        expect(solved([finding('guarantee', 'D4', 'R7')])).toMatchObject({ R7: 'violated', table: 'proved' });
    });

    it('proves nothing when no input is left, or when the solver gave up', () => {
        expect(solved([finding('domain', 'A8')])).toMatchObject({ table: 'violated', R1: 'failed', R7: 'failed' });
        expect(new Set(Object.values(solved([], ['too hard'])))).toEqual(new Set(['timeout']));
    });

    const suite: Suite = {
        constants: { Max: 2 },
        guarantees: [
            { id: 'kept', from: 'R1' },
            { id: 'filled', from: 'R11' },
        ],
        scenarios: [
            { id: 'race', from: 'R1.S1' },
            { id: 'restored', from: 'R9.S1' },
        ],
        left_out: [
            { from: 'R9', because: 'why' },
            { from: 'R2', because: 'no such read' },
        ],
    };
    const model = (change: Partial<Model> = {}): Model => ({
        ok: true,
        id: 'm',
        verdict: '',
        missed: [],
        idle: [],
        ...change,
    });

    it('takes a model only within its bounds and only for the rules it checks', () => {
        const results = readModel(CONTRACT, suite, [model(), model()]);
        expect(said(results)).toMatchObject({ R1: 'bounded', R2: 'unsupported', R9: 'unsupported', R11: 'bounded' });
        expect(results.find((r) => r.requirement === 'R1')?.bounds).toBe('Max = 2');
    });

    it('loses no failure of the unchanged model', () => {
        const missed = [{ kind: 'unreachable', id: 'restored', steps: [] }];
        expect(said(readModel(CONTRACT, suite, [model({ missed, idle: ['filled'] })]))).toMatchObject({
            R9: 'violated',
            R11: 'failed',
        });
    });

    it('trusts no expectation of a suite that lets a mutant pass', () => {
        const outcomes = said(readModel(CONTRACT, suite, [model(), model({ ok: false, verdict: 'survived' })]));
        expect(outcomes).toMatchObject({ R1: 'failed', R11: 'failed' });
    });

    it(
        'credits a contract with no model written for another one',
        async () => {
            const { file } = alone(TEXT);
            for (const name of ['TaskVolume.tla', 'mutants.yaml', 'requirements.yaml'])
                writeFileSync(join(file, '..', name), readFileSync(join(VOLUME, '..', name)));
            const draft = join(file, '..', 'draft.yaml');
            writeFileSync(draft, TEXT);
            const model = checksFor(CONTRACT, draft)['state model'];
            const results = await collect(['state model', model as object], CONTRACT, draft, 60);
            expect(new Set(results.map((r) => r.outcome))).toEqual(new Set(['failed']));
        },
        RUN_MS
    );
});

describe('a rule reworded under its old id', () => {
    it(
        'is supported by no check written for the old wording',
        async () => {
            const { file } = alone(TEXT);
            for (const name of ['TaskVolume.tla', 'mutants.yaml'])
                writeFileSync(join(file, '..', name), readFileSync(join(VOLUME, '..', name)));
            writeFileSync(file, approved(edited('eventually: accept_delete', 'eventually: keep')));
            const { code, text } = await run(['--enforce', file]);
            expect(code).toBe(1);
            expect(text).toMatch(/blocked: R7: cleanup game failed: .*not the promise the game models/);
            expect(text).toMatch(/blocked: R7: state model failed: .*changed since the expectations/);
        },
        RUN_MS
    );
});

describe('a check in its own process', () => {
    const outcomes = async (seconds: number, script: string) => {
        const table = checksFor(CONTRACT, VOLUME)['decision table'];
        const results = await collect(['decision table', table as object], CONTRACT, VOLUME, seconds, ['-e', script]);
        expect(results.map(({ requirement }) => requirement).sort()).toEqual(['table', ...RULES].sort());
        return [...new Set(results.map(({ outcome }) => outcome))];
    };

    // A check runs a minute on a slow machine, and a test runner's worker answers none of its calls while this
    // process is blocked: past 60 s they all fail, with every test passed (`vitest.yield.ts`).
    it('leaves this process free to run its own timers while the check runs', async () => {
        let turns = 0;
        const ticker = setInterval(() => {
            turns += 1;
        }, 20);
        try {
            expect(await outcomes(30, 'setTimeout(() => console.log("[]"), 500)')).toEqual(['failed']);
        } finally {
            clearInterval(ticker);
        }
        expect(turns).toBeGreaterThan(5);
    });

    it('is a timeout when it does not end, whatever it printed', async () => {
        expect(await outcomes(1, 'console.log("[]"); for (;;);')).toEqual(['timeout']);
    });

    it('is failed when it crashes, prints something else, or leaves a rule out', async () => {
        expect(await outcomes(30, 'throw new Error("broken")')).toEqual(['failed']);
        expect(await outcomes(30, 'console.log("fine")')).toEqual(['failed']);
        expect(await outcomes(30, 'console.log(JSON.stringify([{ requirement: "R1", outcome: "great" }]))')).toEqual([
            'failed',
        ]);
    });
});

describe('the checks a repository keeps beside its contract', () => {
    const own = (checks: string) => {
        const { file } = alone(TEXT);
        writeFileSync(join(file, '..', 'checks.mjs'), checks);
        return file;
    };

    it('leaves a rule about time without support when there is none', async () => {
        const { code, text } = await run(['--enforce', own('export default {};')]);
        expect(code).toBe(1);
        expect(text).toContain('blocked: R7: no check supports it');
    });

    it('counts what they say, and goes stale when one of their files changes', async () => {
        const file = own(`export default { mine: { tool: 'by hand', inputs: ['note.md'], rules: ({ id }) => id === 'R7',
            run: () => [{ requirement: 'R7', outcome: 'bounded', bounds: 'three rounds' }] } };`);
        const [note, saved] = [join(file, '..', 'note.md'), join(file, '..', 'saved.json')];
        writeFileSync(note, 'one');
        const { code, text } = await run(['--enforce', '--save', saved, file]);
        expect(text).toContain('bounded: mine (by hand), three rounds');
        expect(code).toBe(0);
        writeFileSync(note, 'two');
        expect((await run(['--reuse', saved, file])).text).toMatch(/changed since: \S*note\.md/);
    });

    it('exits 2 when they do not load, or do not answer, in time', async () => {
        for (const hung of [
            'for (;;);',
            "export default { mine: { tool: 't', inputs: [], rules: () => { for (;;); }, run: () => [] } };",
        ]) {
            const { code, text } = await run(['--timeout', '2', own(hung)]);
            expect(code).toBe(2);
            expect(text).toContain('did not load in 2 s');
        }
    });

    it('exits 2 when they cannot be read, rather than leave them out', async () => {
        for (const broken of [
            "export default { mine: { tool: 't', inputs: ['gone.md'], rules: () => true, run: () => [] } };",
            "export default { mine: { tool: 't', inputs: [], rules: ({ id }) => id === 'R1' || id.gone.x, run: () => [] } };",
            'export default {',
            'export const other = 1;',
            'export default { mine: { run: () => [] } };',
            "export default { 'decision table': { tool: 't', inputs: [], rules: () => true, run: () => [] } };",
        ])
            expect((await run([own(broken)])).code, broken).toBe(2);
    });
});

describe('spec-evidence.mjs', () => {
    it(
        'shows proof, bounds, gaps and versions for the shipped contract, and reuses them only while they hold',
        async () => {
            const { saved } = alone(TEXT);
            const { code, text } = await run(['--enforce', '--save', saved, VOLUME]);
            expect(code).toBe(0);
            expect(text).toMatch(/^R1: .*\n {2}assumes A1, A5, A6\n {2}proved: decision table \(z3-solver \d/m);
            expect(text).toMatch(/bounded: state model \(tla \d[^)]*\), MaxClaims = \d/);
            expect(text).toContain('unsupported: state model');
            expect(text).toMatch(
                /^R7: .*\n.*\n.*unsupported: decision table.*\n(?: {2}.*\n)* {2}proved: cleanup game/m
            );

            expect((await run(['--reuse', saved, VOLUME])).text).toMatch(/ready$/);
            const old = JSON.parse(readFileSync(saved, 'utf8'));
            old.inputs['specs/task-volume/TaskVolume.tla'] = 'another';
            writeFileSync(saved, JSON.stringify(old));
            const again = await run(['--reuse', saved, VOLUME]);
            expect(again.text).toMatch(/advice only/);
            expect(again.text).toContain('changed since: specs/task-volume/TaskVolume.tla');
        },
        RUN_MS
    );

    it('names the present contract in a brief made from older evidence', async () => {
        const { file, saved, brief } = alone(edited('A reaper keeps running its rounds.', 'A reaper runs once.'));
        const older = { format: 1, commit: null, ...evidenceWith(() => ({})) };
        writeFileSync(saved, JSON.stringify(older));
        expect((await run(['--reuse', saved, '--brief', brief, file])).code).toBe(0);
        const handed = readFileSync(brief, 'utf8');
        expect(handed).toContain(hashOf(parsed(readFileSync(file, 'utf8'))));
        expect(handed).not.toContain(older.contract.content);
        expect(handed).toContain('NOT READY');
    });

    it('exits 2 on bad usage, an invalid contract, an unknown rule and evidence it did not save', async () => {
        const { file, saved } = alone(edited('SHALL NOT accept', 'does not accept'));
        for (const args of [
            [],
            ['--enforced', VOLUME],
            ['--timeout', 'soon', VOLUME],
            ['--save', saved, '--reuse', saved, VOLUME],
            ['--enforce', '--reuse', saved, VOLUME],
            [file],
            ['--require', 'R1,R99', VOLUME],
            ['--reuse', saved, VOLUME],
        ])
            expect((await run(args)).code, args.join(' ')).toBe(2);
    });
});
