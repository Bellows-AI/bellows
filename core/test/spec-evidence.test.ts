/**
 * `scripts/spec-evidence.mjs`: what the tools say about each rule before an agent is dispatched, and the opt-in gate.
 * A timeout, a broken check, stale evidence or an unsupported rule must never read as support.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const load = async (script: string): Promise<unknown> =>
    await import(/* @vite-ignore */ new URL(`../../scripts/${script}`, import.meta.url).href);

type Result = { requirement: string; check: string; tool: string; outcome: string; bounds?: string; detail?: string };
type Evidence = {
    contract: { id: string; revision: number; content: string };
    inputs: Record<string, string>;
    results: Result[];
};
type Contract = { guarantees: { id: string }[]; unknowns: { decided?: string }[] } & Record<string, unknown>;

const { blockersOf, collect, main, refresh } = (await load('spec-evidence.mjs')) as {
    blockersOf: (contract: Contract, evidence: Evidence, required: string[]) => string[];
    collect: (name: string, contract: Contract, file: string, seconds: number, command?: string[]) => Result[];
    main: (args: string[], print: (line: string) => void) => number;
    refresh: (evidence: Evidence, contract: Contract, inputs: Record<string, string>) => Evidence;
};
const { checkContract, hashOf, readRepoFile } = (await load('spec-requirements.mjs')) as {
    checkContract: (text: string, read: (path: string) => string | null) => { contract: Contract | null };
    hashOf: (contract: Contract) => string;
    readRepoFile: (path: string) => string | null;
};

const VOLUME = fileURLToPath(new URL('../../specs/task-volume/requirements.yaml', import.meta.url));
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

const run = (args: string[]) => {
    const lines: string[] = [];
    const code = main(args, (line) => lines.push(line));
    return { code, text: lines.join('\n') };
};
/** The contract alone in a directory: no state model, so a run takes seconds. */
const alone = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'spec-evidence-'));
    writeFileSync(join(dir, 'requirements.yaml'), text);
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
        () => {
            const { file, brief } = alone(TEXT);
            const { code, text } = run(['--enforce', '--brief', brief, file]);
            expect(text).toMatch(/ready$/);
            expect(code).toBe(0);
            const handed = readFileSync(brief, 'utf8');
            expect(handed).toContain(`task-volume-ownership revision ${CONTRACT.revision}`);
            expect(handed).toContain(hashOf(CONTRACT));
            expect(handed).toContain('- A3: Each request the reaper keeps making');
            expect(handed).not.toContain('NOT READY');
        },
        RUN_MS
    );

    it(
        'blocks a contract edited after its approval, and leaves no brief behind',
        () => {
            const { file, brief } = alone(edited('A reaper keeps running its rounds.', 'A reaper runs once.'));
            writeFileSync(brief, 'an older brief');
            const { code, text } = run(['--enforce', '--brief', brief, file]);
            expect(code).toBe(1);
            expect(text).toContain('blocked: the contract changed after its approval');
            expect(existsSync(brief)).toBe(false);
        },
        RUN_MS
    );

    it(
        'blocks a rule the table breaks, though the owner approved it, and shows the input',
        () => {
            const broken = approved(
                edited(
                    'volume.state: [adopted, deleting] }\n    then: reject_delete',
                    'volume.state: [adopted, deleting] }\n    then: accept_delete'
                )
            );
            const { code, text } = run(['--enforce', alone(broken).file]);
            expect(code).toBe(1);
            expect(text).toMatch(/blocked: R1: decision table violated: guarantee D2, R1.*"volume.state":"adopted"/);
        },
        RUN_MS
    );

    it(
        'only advises without the flag, and marks the brief',
        () => {
            const { file, brief } = alone(edited('review: approved', 'review: pending'));
            const { code, text } = run(['--brief', brief, file]);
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

describe('a check in its own process', () => {
    const outcomes = (seconds: number, script: string) => {
        const results = collect('decision table', CONTRACT, VOLUME, seconds, ['-e', script]);
        expect(results.map(({ requirement }) => requirement).sort()).toEqual(['table', ...RULES].sort());
        return [...new Set(results.map(({ outcome }) => outcome))];
    };

    it('is a timeout when it does not end, whatever it printed', () => {
        expect(outcomes(1, 'console.log("[]"); for (;;);')).toEqual(['timeout']);
    });

    it('is failed when it crashes, prints something else, or leaves a rule out', () => {
        expect(outcomes(30, 'throw new Error("broken")')).toEqual(['failed']);
        expect(outcomes(30, 'console.log("fine")')).toEqual(['failed']);
        expect(outcomes(30, 'console.log(JSON.stringify([{ requirement: "R1", outcome: "great" }]))')).toEqual([
            'failed',
        ]);
    });
});

describe('scripts/spec-evidence.mjs', () => {
    it(
        'shows proof, bounds, gaps and versions for the shipped contract, and reuses them only while they hold',
        () => {
            const { saved } = alone(TEXT);
            const { code, text } = run(['--enforce', '--save', saved, VOLUME]);
            expect(code).toBe(0);
            expect(text).toMatch(/^R1: .*\n {2}assumes A1, A5, A6\n {2}proved: decision table \(z3-solver \d/m);
            expect(text).toMatch(/bounded: state model \(tla \d[^)]*\), MaxClaims = \d/);
            expect(text).toContain('unsupported: state model');
            expect(text).toMatch(/^R7: .*\n.*\n.*unsupported: decision table.*\n {2}proved: cleanup game/m);

            expect(run(['--enforce', '--reuse', saved, VOLUME]).code).toBe(0);
            const old = JSON.parse(readFileSync(saved, 'utf8'));
            old.inputs['specs/task-volume/TaskVolume.tla'] = 'another';
            writeFileSync(saved, JSON.stringify(old));
            const again = run(['--enforce', '--reuse', saved, VOLUME]);
            expect(again.code).toBe(1);
            expect(again.text).toContain('changed since: specs/task-volume/TaskVolume.tla');
        },
        RUN_MS
    );

    it('exits 2 on bad usage, an invalid contract, an unknown rule and evidence it did not save', () => {
        const { file, saved } = alone(edited('SHALL NOT accept', 'does not accept'));
        for (const args of [
            [],
            ['--enforced', VOLUME],
            ['--timeout', 'soon', VOLUME],
            ['--save', saved, '--reuse', saved, VOLUME],
            [file],
            ['--require', 'R1,R99', VOLUME],
            ['--reuse', saved, VOLUME],
        ])
            expect(run(args).code, args.join(' ')).toBe(2);
    });
});
