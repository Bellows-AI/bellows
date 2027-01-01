import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/** The decision tables of the contracts under `specs/`, checked by Z3: no gap, no conflict, no dead row. */
type Value = string | boolean;
type Input = Record<string, Value>;
type Condition = Record<string, Value | Value[]>;
interface Contract {
    inputs: { id: string; values?: string[] }[];
    actions: { id: string; by: string }[];
    assumptions: { id: string; excludes?: Condition }[];
    guarantees: { id: string; when: Condition; must?: string | string[]; must_not?: string | string[] }[];
    decisions: { id: string; by: string; when: Condition; then: string | string[] }[];
}
interface Finding {
    kind: string;
    rules: string[];
    input: Input | null;
    message: string;
}
const load = async (script: string) =>
    await import(
        /* @vite-ignore */ new URL(`../../plugins/dev-toolkit/skills/spec-contract/scripts/${script}`, import.meta.url)
            .href
    );
const { checkContract, readerFor } = (await load('spec-requirements.mjs')) as {
    checkContract: (text: string, read: (path: string) => string | null) => { contract: Contract | null };
    readerFor: (contractFile: string) => (path: string) => string | null;
};
/** Reads what a contract of this repository cites. */
const readRepoFile = readerFor(fileURLToPath(import.meta.url));
const { main, solveContract, solverVersion, stopSolver } = (await load('spec-solve.mjs')) as {
    main: (files: string[], print: (line: string) => void, options?: { rlimit?: number }) => Promise<number>;
    solveContract: (
        contract: Contract,
        options?: { rlimit?: number }
    ) => Promise<{ findings: Finding[]; unknown: string[] }>;
    solverVersion: () => Promise<string>;
    stopSolver: () => Promise<void>;
};

const pathOf = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const fixture = (name: string) => pathOf(`./fixtures/spec-solve/${name}.yaml`);
const listOf = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : ([value].flat() as T[]));

function read(file: string, from = '', to = ''): Contract {
    const text = readFileSync(file, 'utf8');
    expect(text, `${file} holds "${from}"`).toContain(from);
    const { contract } = checkContract(text.replace(from, to), readRepoFile);
    if (!contract) throw new Error(`${file} is not a valid contract`);
    return contract;
}
async function run(files: string[], options?: { rlimit?: number }) {
    const out: string[] = [];
    const code = await main(files, (line) => out.push(line), options);
    return { code, text: out.join('\n') };
}
/**
 * The same questions answered by trying every input, without the solver. Each actor is asked only about the inputs its
 * rows or an exclusion name: the others cannot change its answer, and all of them together are too many to list.
 */
function byEnumeration(contract: Contract) {
    const holds = (when: Condition, input: Input) =>
        Object.entries(when).every(([id, value]) => listOf(value).includes(input[id] as Value));
    const excluded = contract.assumptions.flatMap((a) => (a.excludes ? [a.excludes] : []));
    const permittedFor = (actor: string) => {
        const conditions = contract.decisions.filter((row) => row.by === actor).map((row) => row.when);
        const named = new Set([...conditions, ...excluded].flatMap((when) => Object.keys(when)));
        return contract.inputs
            .filter(({ id }) => named.has(id))
            .reduce<Input[]>(
                (all, { id, values }) =>
                    all.flatMap((input) => (values ?? [true, false]).map((v) => ({ ...input, [id]: v }))),
                [{}]
            )
            .filter((input) => !excluded.some((when) => holds(when, input)));
    };
    const kinds = new Set<string>();
    const reached = new Set<string>();
    for (const actor of new Set(contract.actions.map((action) => action.by))) {
        for (const input of permittedFor(actor)) {
            const rows = contract.decisions.filter((row) => row.by === actor && holds(row.when, input));
            for (const row of rows) reached.add(row.id);
            if (rows.length === 0) kinds.add('gap');
            if (new Set(rows.map((row) => [...new Set(listOf(row.then))].sort().join())).size > 1)
                kinds.add('conflict');
        }
    }
    if (contract.decisions.some((row) => !reached.has(row.id))) kinds.add('unreachable');
    return [...kinds].sort();
}

afterAll(() => stopSolver());

describe('spec-solve.mjs', () => {
    it('names the input no row covers and the rows that come closest', async () => {
        const { findings } = await solveContract(read(fixture('gap')));
        expect(findings).toMatchObject([
            { kind: 'gap', rules: ['D1', 'D2'], input: { 'door.state': 'jammed', 'door.locked': false } },
        ]);
    });

    it('names two rows that disagree and an input both cover', async () => {
        const { findings } = await solveContract(read(fixture('conflict')));
        expect(findings).toMatchObject([
            { kind: 'conflict', rules: ['D2', 'D3'], input: { 'door.state': 'closed', 'door.locked': false } },
        ]);
    });

    it('sees the conflict behind an action one row names twice', async () => {
        const between =
            '\n    because: R1\n    open: U1\n  - id: D3\n    by: motor\n    when: { door.locked: false, door.state: closed }\n    ';
        const contract = read(
            fixture('conflict'),
            `then: turn${between}then: wait`,
            `then: [turn, turn]${between}then: [turn, wait]`
        );
        const { findings } = await solveContract(contract);
        expect(findings).toMatchObject([{ kind: 'conflict', rules: ['D2', 'D3'] }]);
    });

    it('names a row that no permitted input reaches and the assumption that rules it out', async () => {
        const { findings } = await solveContract(read(fixture('unreachable')));
        expect(findings).toMatchObject([{ kind: 'unreachable', rules: ['D3', 'A2'], input: null }]);
    });

    it('accepts a row that leaves the choice open, and an input an assumption rules out', async () => {
        const { findings, unknown } = await solveContract(read(fixture('complete')));
        expect({ findings, unknown }).toEqual({ findings: [], unknown: [] });
    });

    it('names a row that allows what a guarantee forbids', async () => {
        const contract = read(fixture('complete'), 'then: wait\n    because', 'then: [turn, wait]\n    because');
        const { findings } = await solveContract(contract);
        expect(findings).toMatchObject([{ kind: 'guarantee', rules: ['D1', 'R1'], input: { 'door.locked': true } }]);
    });

    it('names a row that leaves out what a guarantee demands', async () => {
        const contract = read(fixture('complete'));
        contract.guarantees.push({ id: 'R2', when: { 'door.state': 'open', 'door.locked': false }, must: 'turn' });
        const { findings } = await solveContract(contract);
        expect(findings).toMatchObject([{ kind: 'guarantee', rules: ['D2', 'R2'] }]);
    });

    it('names a scenario whose outcome the table does not allow', async () => {
        const contract = read(fixture('complete'), 'then: wait\n    because', 'then: turn\n    because');
        contract.guarantees = [];
        const { findings } = await solveContract(contract);
        expect(findings).toMatchObject([{ kind: 'scenario', rules: ['D1', 'R1.S1'] }]);
    });

    it('reports an input domain the assumptions empty, before any rule is asked', async () => {
        const contract = read(fixture('complete'));
        contract.assumptions.push({ id: 'A3', excludes: { 'door.locked': [true, false] } });
        const { findings } = await solveContract(contract);
        expect(findings).toMatchObject([{ kind: 'domain', rules: ['A3'], input: null }]);
    });

    it('answers unknown, never success, when the solver gives up', async () => {
        const { findings, unknown } = await solveContract(read(fixture('complete')), { rlimit: 1 });
        expect(findings).toEqual([]);
        expect(unknown.length).toBeGreaterThan(0);
        const { code, text } = await run([fixture('complete')], { rlimit: 1 });
        expect(code).toBe(3);
        expect(text).toContain('unknown:');
        expect(text).not.toContain('no gap');
    });

    it('exits 0 proved, 1 with a finding and its replay command, 2 for a file it cannot read as a contract', async () => {
        expect((await run([fixture('complete')])).code).toBe(0);
        const gap = await run([fixture('gap')]);
        expect(gap.code).toBe(1);
        expect(gap.text).toContain('door.state=jammed door.locked=false');
        expect(gap.text).toContain(
            'replay: sh plugins/dev-toolkit/skills/spec-contract/contract.sh solve core/test/fixtures/spec-solve/gap.yaml'
        );
        expect((await run([])).code).toBe(2);
        expect((await run([`${fixture('gap')}.none`])).code).toBe(2);
        const invalid = await run([pathOf('./fixtures/spec-requirements/valid.yaml')]);
        expect(invalid.code).toBe(2);
        expect(invalid.text).toContain('error: S1: notes.md is not a file of this repository');
        expect((await run([fixture('gap'), `${fixture('gap')}.none`])).code).toBe(2);
    });

    it('exits 3 when the solver cannot start', () => {
        const script = pathOf('../../plugins/dev-toolkit/skills/spec-contract/scripts/spec-solve.mjs');
        const { status, stdout } = spawnSync(process.execPath, ['--jitless', script, fixture('complete')], {
            encoding: 'utf8',
        });
        expect(stdout).toContain('unknown: the solver failed');
        expect(status).toBe(3);
    });

    it('runs the solver version package.json pins', async () => {
        const { devDependencies } = JSON.parse(readFileSync(pathOf('../../package.json'), 'utf8'));
        expect(devDependencies['z3-solver']).toMatch(/^\d+\.\d+\.\d+$/);
        expect(await solverVersion()).toBe(devDependencies['z3-solver']);
    });

    it.each(['complete', 'gap', 'conflict', 'unreachable'])('agrees with trying every input: %s', async (name) => {
        const contract = read(fixture(name));
        const { findings } = await solveContract(contract);
        expect([...new Set(findings.map((f) => f.kind))].sort()).toEqual(byEnumeration(contract));
    });
});

describe('the contracts under specs/', () => {
    const specs = pathOf('../../specs');
    const files = readdirSync(specs, { recursive: true, encoding: 'utf8' }).filter((f) =>
        f.endsWith('requirements.yaml')
    );

    it.each(files)('%s has no gap, conflict or dead row', async (file) => {
        const contract = read(`${specs}/${file}`);
        const { findings, unknown } = await solveContract(contract);
        expect({ findings, unknown }).toEqual({ findings: [], unknown: [] });
        expect(byEnumeration(contract)).toEqual([]);
    });

    it('finds an actor of the task volume table left without any row', async () => {
        const contract = read(`${specs}/task-volume/requirements.yaml`);
        contract.decisions = contract.decisions.filter((row) => row.by !== 'claim');
        const { findings } = await solveContract(contract);
        expect(findings).toMatchObject([
            {
                kind: 'gap',
                rules: [],
                message: 'the claim has actions but no row',
                input: { 'claim.listed': expect.any(String) },
            },
        ]);
    });

    it('finds the hole a removed row of the task volume table leaves', async () => {
        const contract = read(`${specs}/task-volume/requirements.yaml`);
        contract.decisions = contract.decisions.filter((row) => row.id !== 'D14');
        const { findings } = await solveContract(contract);
        expect(findings).toMatchObject([
            {
                kind: 'gap',
                input: { 'claim.listed': 'present', 'claim.stamp': 'accepted', 'volume.state': 'deleting' },
            },
        ]);
    });
});
