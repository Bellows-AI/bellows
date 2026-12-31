/**
 * `spec-mutants.mjs`: a broken model must break an expectation taken from the contract. The outcomes of the
 * three mutants of the historical race are written out here, so neither the model nor `mutants.yaml` can drift alone.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from 'tla';
import { beforeAll, describe, expect, it } from 'vitest';

const load = async (script: string): Promise<unknown> =>
    await import(
        /* @vite-ignore */ new URL(`../../plugins/dev-toolkit/skills/spec-contract/scripts/${script}`, import.meta.url)
            .href
    );

type Rule = { id: string; from: string | string[]; reach?: string; always?: string };
type Mutant = {
    id: string;
    edits: { find: string; replace: string }[];
    breaks?: string | string[] | undefined;
    equivalent?: { because: string; definition: string; over?: string } | undefined;
};
type Suite = { scenarios: Rule[]; guarantees: Rule[]; left_out: Omit<Rule, 'id'>[]; mutants: Mutant[] };
type Report = {
    id: string;
    ok: boolean;
    verdict: string;
    missed: { kind: string; id: string; steps: string[] }[];
    idle: string[];
};

const { main, mutate, problemsOf, readSuite, runSuite } = (await load('spec-mutants.mjs')) as {
    main: (args: string[], print: (line: string) => void) => Promise<number>;
    mutate: (source: string, mutant: Mutant) => string;
    problemsOf: (suite: Suite, source: string, rules: string[]) => string[];
    readSuite: (file: string, text?: string) => { suite: Suite; source: string; problems: string[]; outdated: boolean };
    runSuite: (suite: Suite, source: string) => Promise<Report[]>;
};

const FILE = fileURLToPath(new URL('../../specs/task-volume/mutants.yaml', import.meta.url));
/** The suite runs one search per model and expectation. */
const SUITE_TIMEOUT_MS = 180_000;

const { suite, source, problems } = readSuite(FILE);
/** The suite with these mutants alone; `change` edits the first one. */
const only = (ids: string[], change: Partial<Mutant> = {}): Suite => ({
    ...structuredClone(suite),
    mutants: suite.mutants
        .filter(({ id }) => ids.includes(id))
        .map((mutant, i) => (i === 0 ? { ...mutant, ...change } : mutant)),
});
const rules = [...suite.scenarios, ...suite.guarantees, ...suite.left_out].flatMap(({ from }) => from);

describe('specs/task-volume/mutants.yaml', () => {
    let reports: Record<string, Report>;
    const missedBy = (id: string) => reports[id]?.missed.map((miss) => `${miss.kind} ${miss.id}`) ?? [];

    beforeAll(async () => {
        expect(problems).toEqual([]);
        reports = Object.fromEntries((await runSuite(suite, source)).map((report) => [report.id, report]));
    }, SUITE_TIMEOUT_MS);

    it('meets every expectation unchanged, with every guarantee exercised', () => {
        expect(reports.unchanged).toMatchObject({ ok: true, missed: [], idle: [] });
    });

    it('has no finding', () => {
        expect(Object.values(reports).filter((report) => !report.ok)).toEqual([]);
    });

    it('without the ownership check, replays the race that was found', () => {
        const miss = reports.no_ownership_check?.missed.find(({ id }) => id === 'adopted_volume_stays');
        expect(miss?.steps.slice(-5)).toEqual(['Scan', 'Reread', 'FollowUp', 'Claim', 'Delete']);
    });

    it('without adoption, loses the scenario and says the guarantee has nothing to protect', () => {
        expect(missedBy('no_adoption')).toContain('unreachable adopted_before_delete');
        expect(reports.no_adoption?.idle).toEqual(['adopted_volume_stays', 'stamped_volume_stays']);
    });

    it('without any deletion, loses the cleanup', () => {
        expect(missedBy('no_deletion')).toEqual(
            expect.arrayContaining(['unreachable finished_thread_cleaned', 'broken unused_volume_goes'])
        );
    });

    it('proves the equivalent mutant instead of calling it noticed', () => {
        expect(reports.no_uid_check).toMatchObject({ ok: true, missed: [] });
        expect(reports.no_uid_check?.verdict).toMatch(/^equivalent/);
    });
});

describe('spec-mutants.mjs', () => {
    const verdictOf = async (changed: Suite) => (await runSuite(changed, source)).at(-1);

    it('flags a mutant nothing notices', async () => {
        const report = await verdictOf(
            only(['no_uid_check'], { equivalent: undefined, breaks: 'adopted_volume_stays' })
        );
        expect(report?.ok).toBe(false);
        expect(report?.verdict).toMatch(/^survived/);
    }, 60_000);

    it('refuses to call a mutant equivalent when an expectation notices it, or when a step changes', async () => {
        const noticed = only(['ttl_ignored'], {
            breaks: undefined,
            equivalent: { because: 'x', definition: 'Condemned' },
        });
        expect((await verdictOf(noticed))?.verdict).toContain('an expectation notices it');
        const unproved = only(['no_uid_check'], {
            edits: [{ find: 'IF Listed = {} THEN 1', replace: 'IF Listed = {} THEN 2' }],
            equivalent: { because: 'x', definition: 'NextGen' },
        });
        expect(await verdictOf(unproved)).toMatchObject({ ok: false, verdict: expect.stringContaining('differs') });
    }, 60_000);

    it('takes no word for an equivalence it cannot compare', async () => {
        const elsewhere = only(['no_uid_check'], { edits: [{ find: ' \\/ RoundFails\n', replace: '\n' }] });
        await expect(runSuite(elsewhere, source)).rejects.toThrow('edits more than Deletable');
        const nowhere = only(['no_uid_check'], {
            equivalent: { because: 'x', definition: 'Deletable', over: '{}' },
        });
        await expect(runSuite(nowhere, source)).rejects.toThrow('over Gens, not over {}');
        const byValue = only(['no_uid_check'], {
            edits: [{ find: 'vol[g].st = st}', replace: 'vol[g].st = st /\\ TRUE}' }],
            equivalent: { because: 'x', definition: 'In', over: '{}' },
        });
        await expect(runSuite(byValue, source)).rejects.toThrow('the model asks In("unschedulable") over undefined');
        const first = only(['no_uid_check'], {
            edits: [
                {
                    find: '    /\\ age = 0\n    /\\ reap = NoReap',
                    replace: '    /\\ age \\in 0..1\n    /\\ reap = NoReap',
                },
            ],
            equivalent: { because: 'x', definition: 'Init' },
        });
        await expect(runSuite(first, source)).rejects.toThrow('shapes the first states');
        const primed = only(['no_last_read'], {
            breaks: undefined,
            equivalent: { because: 'x', definition: 'Reread' },
        });
        await expect(runSuite(primed, source)).rejects.toThrow('next state');
    });

    it('notices that the contract moved on without its expectations', () => {
        const text = readFileSync(FILE, 'utf8');
        expect(readSuite(FILE, text).outdated).toBe(false);
        expect(readSuite(FILE, text.replace(/^content: .*$/m, 'content: sha256:0')).outdated).toBe(true);
    });

    it('refuses a field nothing reads', () => {
        const text = readFileSync(FILE, 'utf8');
        const withField = (after: string, field: string) =>
            readSuite(FILE, text.replace(after, `${after}${field}`)).problems;
        expect(withField('    from: R1.S1\n', '    always: "FALSE"\n')).toEqual([
            'adopted_before_delete: has an unknown field: always',
        ]);
        expect(withField('    from: R1\n', '    alway: "FALSE"\n')).toEqual([
            'adopted_volume_stays: has an unknown field: alway',
        ]);
        expect(withField('contract: requirements.yaml\n', 'notes: x\n')).toEqual([
            'the suite has an unknown field: notes',
        ]);
    });

    it('flags a mutant noticed by something other than what it names', async () => {
        expect(await verdictOf(only(['ttl_ignored'], { breaks: 'adopted_volume_stays' }))).toMatchObject({
            ok: false,
            verdict: 'noticed, but not by adopted_volume_stays',
        });
    }, 60_000);

    it('fails, never passes, when the checker cannot answer', async () => {
        const changed = only([]);
        changed.scenarios = changed.scenarios.map((scenario) => ({ ...scenario, reach: 'nonsense' }));
        await expect(runSuite(changed, source)).rejects.toThrow();
    });

    it('refuses an edit that does not change exactly one place', () => {
        const edit =
            (find: string, replace = '') =>
            () =>
                mutate('a b b', { id: 'm', edits: [{ find, replace }] });
        expect(edit('c')).toThrow('0 times');
        expect(edit('b')).toThrow('2 times');
        expect(edit('a', 'a')).toThrow('replaced by itself');
    });

    it('refuses an expectation built on a definition of the model', () => {
        const changed = only([]);
        changed.guarantees = changed.guarantees.map((rule, i) => (i === 0 ? { ...rule, always: 'AdoptedKept' } : rule));
        expect(problemsOf(changed, source, rules)).toEqual([
            'adopted_volume_stays: uses AdoptedKept, which the model defines and a mutant may change',
        ]);
    });

    it('refuses a mutant that says nothing about what notices it', () => {
        expect(problemsOf(only(['ttl_ignored'], { breaks: [] }), source, rules)).toEqual([
            'ttl_ignored: needs either breaks or equivalent',
        ]);
    });

    it('refuses a rule of the contract that is neither covered nor left out', () => {
        const changed = only([]);
        changed.left_out.shift();
        expect(problemsOf(changed, source, rules)).toEqual([
            'R2: has no expectation and is not left out',
            'R2.S1: has no expectation and is not left out',
        ]);
    });

    it('exits 2 for no file and for a file that is no suite', async () => {
        const lines: string[] = [];
        const print = (line: string) => lines.push(line);
        expect(await main([], print)).toBe(2);
        expect(await main([FILE.replace('mutants.yaml', 'requirements.yaml')], print)).toBe(2);
        expect(await main([`${FILE}.missing`], print)).toBe(2);
        expect(lines[0]).toContain('usage');
    });

    it(
        '--write saves models the checker replays on their own',
        async () => {
            const dir = mkdtempSync(join(tmpdir(), 'spec-mutants-'));
            try {
                const lines: string[] = [];
                expect(await main(['--write', dir, FILE], (line: string) => lines.push(line))).toBe(0);
                expect(lines.some((line) => line.endsWith('no_ownership_check: noticed'))).toBe(true);
                const saved = (name: string) => readFileSync(join(dir, 'no_ownership_check', name), 'utf8');
                const { status } = await check({
                    source: saved('TaskVolume.tla'),
                    config: saved('adopted_volume_stays.cfg'),
                    workers: 1,
                    onPrint: () => {},
                });
                expect(status).toBe('invariant-violation');
                expect(existsSync(join(dir, 'unchanged', 'same_as_no_uid_check.cfg'))).toBe(true);
            } finally {
                rmSync(dir, { recursive: true });
            }
        },
        SUITE_TIMEOUT_MS
    );
});
