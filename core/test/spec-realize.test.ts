import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const load = async (script: string) =>
    await import(
        /* @vite-ignore */ new URL(`../../plugins/dev-toolkit/skills/spec-contract/scripts/${script}`, import.meta.url)
            .href
    );

type Node = { id: string; at: string; sent?: boolean; next: { to: string; say: string }[] };
type Clause = {
    again?: (node: Node) => boolean;
    quiet?: (node: Node) => boolean;
};
type Game = { nodes: Map<string, Node>; starts: string[] };
type Verdict = { wins: string; play?: { steps: { node: Node; say: string }[]; loop: number } };
type Result = {
    named: string[];
    lucky: { say: string }[] | null;
    alone: Verdict;
    any: Verdict;
    table: Verdict;
    apart: Verdict;
    without: (Verdict & { name: string })[];
};
type Contract = object;

const { checkContract, readerFor } = (await load('spec-requirements.mjs')) as {
    checkContract: (text: string, read: (path: string) => string | null) => { contract: Contract | null };
    readerFor: (contractFile: string) => (path: string) => string | null;
};
/** Reads what a contract of this repository cites. */
const readRepoFile = readerFor(fileURLToPath(import.meta.url));
const { APART, CLAUSES, freeGame, main, realize, solve, tableGame } = (await import(
    /* @vite-ignore */ new URL('../../scripts/spec-realize.mjs', import.meta.url).href
)) as {
    APART: Clause;
    CLAUSES: Record<string, Clause>;
    freeGame: (contract: Contract) => Game;
    main: (files: string[], print: (line: string) => void) => number;
    realize: (contract: Contract) => Result;
    solve: (game: Game, clauses: Clause[]) => Verdict;
    tableGame: (contract: Contract) => Game;
};

const pathOf = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SHIPPED = pathOf('../../specs/task-volume/requirements.yaml');

function contractWith(from = '', to = ''): Contract {
    const text = readFileSync(SHIPPED, 'utf8');
    expect(text).toContain(from);
    const { contract } = checkContract(text.replace(from, to), readRepoFile);
    if (!contract) throw new Error('not a valid contract');
    return contract;
}
function run(file: string) {
    const out: string[] = [];
    return { code: main([file], (line) => out.push(line)), text: out.join('\n') };
}

/** The table leaves the reaper no choice, so its game is a plain graph: the environment wins on a cycle that has it all. */
function cycleExists({ nodes, starts }: Game, clauses: Clause[]): boolean {
    const reach = (from: string, skip: (node: Node) => boolean) => {
        const seen = new Set<string>();
        const queue = [from];
        for (const id of queue)
            for (const { to } of nodes.get(id)?.next ?? []) {
                const node = nodes.get(to);
                if (!node || seen.has(to) || skip(node)) continue;
                seen.add(to);
                queue.push(to);
            }
        return seen;
    };
    const quiet = (node: Node) => clauses.some((clause) => clause.quiet?.(node));
    const loops = new Map([...nodes].filter(([, node]) => !quiet(node)).map(([id]) => [id, reach(id, quiet)]));
    const good = [...loops].filter(([id, after]) => {
        const cycle = [...after].filter((other) => loops.get(other)?.has(id)).map((other) => nodes.get(other) as Node);
        return cycle.length > 0 && clauses.every((clause) => !clause.again || cycle.some(clause.again));
    });
    return starts.some((id) => {
        const after = reach(id, () => false).add(id);
        return good.some(([other]) => after.has(other));
    });
}

/** The play never deletes, follows the moves of the game, and its loop honours every clause. */
function expectHonest({ wins, play }: Verdict, clauses: Clause[]) {
    expect(wins).toBe('environment');
    if (!play) throw new Error('no play');
    for (const [i, { node, say }] of play.steps.entries()) {
        const { node: after } = play.steps[i + 1] ?? (play.steps[play.loop] as { node: Node });
        expect(node.next).toContainEqual({ to: after.id, say });
    }
    const loop = play.steps.slice(play.loop).map((step) => step.node);
    expect(play.steps.map((step) => step.say)).not.toContain('delete accepted');
    for (const { again, quiet } of clauses) {
        if (again) expect(loop.some(again)).toBe(true);
        if (quiet) expect(loop.some(quiet)).toBe(false);
    }
}

describe('scripts/spec-realize.mjs', () => {
    const shipped = realize(contractWith());

    it('tells one lucky play from a promise: without assumptions the environment keeps the volume', () => {
        expect(shipped.lucky?.at(-1)?.say).toBe('delete accepted');
        expectHonest(shipped.alone, []);
    });

    it('proves the deletion for the decision table under the assumptions the guarantee names', () => {
        expect(shipped.named).toEqual(Object.keys(CLAUSES));
        expect(shipped.any.wins).toBe('reaper');
        expect(shipped.table.wins).toBe('reaper');
    });

    it('needs every one of them, and shows an honest play without each', () => {
        expect(shipped.without.map((verdict) => verdict.name)).toEqual(shipped.named);
        for (const verdict of shipped.without) {
            const kept = shipped.named.filter((name) => name !== verdict.name);
            expectHonest(
                verdict,
                kept.map((name) => CLAUSES[name] as Clause)
            );
        }
    });

    it('shows a server whose every sent delete fails, against a reaper that keeps sending', () => {
        const { play } = shipped.without.find((verdict) => verdict.name === 'A3 delete') as Verdict;
        expect(play?.steps.slice(play.loop).map((step) => step.say)).toContain('delete not accepted');
    });

    it('is not enough that the board and the API server each recover, if never when a delete is sent', () => {
        const others = shipped.named.filter((name) => name !== 'A3 delete').map((name) => CLAUSES[name] as Clause);
        expectHonest(shipped.apart, [...others, APART]);
    });

    it('agrees with a search for cycles, for every set of assumptions', () => {
        const game = tableGame(contractWith());
        const free = freeGame(contractWith());
        const all = [...Object.values(CLAUSES), APART];
        const verdicts = new Set<string>();
        for (let set = 0; set < 2 ** all.length; set++) {
            const clauses = all.filter((_, i) => set & (2 ** i));
            const { wins } = solve(game, clauses);
            expect(wins, `set ${set}`).toBe(cycleExists(game, clauses) ? 'environment' : 'reaper');
            // The table asks whenever it may, so no reaper the guarantees allow does better.
            expect(solve(free, clauses).wins, `set ${set}`).toBe(wins);
            verdicts.add(wins);
        }
        expect(verdicts.size).toBe(2);
    });

    it('lets the reaper choose, and makes the environment serve every promise in turn', () => {
        const game = (edges: Record<string, string[]>): Game => ({
            nodes: new Map(
                Object.entries(edges).map(([id, to]) => [
                    id,
                    { id, at: id.startsWith('r') ? 'reaper' : 'round', next: to.map((t) => ({ to: t, say: t })) },
                ])
            ),
            starts: ['r'],
        });
        const visits = (id: string): Clause => ({ again: (node) => node.id === id });
        const split = game({ r: ['a', 'b'], a: ['r'], b: ['r'] });
        expectHonest(solve(split, [visits('r')]), [visits('r')]);
        expect(solve(split, [visits('a')]).wins).toBe('reaper');
        const both = game({ r: ['x'], x: ['a', 'b'], a: ['x'], b: ['x'] });
        expectHonest(solve(both, [visits('a'), visits('b')]), [visits('a'), visits('b')]);
        expect(solve(both, [visits('a'), { quiet: (node) => node.id === 'x' }]).wins).toBe('reaper');
        expect(solve(game({ r: ['a', 'gone'], a: ['r'] }), []).wins).toBe('reaper');
    });

    it('blames the table, not the promise, when a row keeps a volume it could delete', () => {
        const row = 'thread.export: [proved, exhausted] }\n    then: request_delete';
        const { any, table } = realize(contractWith(row, row.replace('request_delete', 'keep')));
        expect([any.wins, table.wins]).toEqual(['reaper', 'environment']);
    });

    it('finds the promise out of reach once the guarantee drops an assumption', () => {
        const { any } = realize(contractWith('assumes: [A2, A3, A4, A7]', 'assumes: [A2, A3, A7]'));
        expect(any.wins).toBe('environment');
    });

    it('refuses a contract whose words it was not written for', () => {
        expect(() => realize(contractWith('A reaper keeps running its rounds.', 'A reaper runs once.'))).toThrow(
            'does not model A2'
        );
        expect(run(pathOf('./fixtures/spec-solve/complete.yaml')).code).toBe(2);
        expect(run(pathOf('./fixtures/missing.yaml')).code).toBe(2);
    });

    it('exits 1 when the promise is out of reach', () => {
        const dir = mkdtempSync(join(tmpdir(), 'spec-realize-'));
        try {
            const file = join(dir, 'requirements.yaml');
            const text = readFileSync(SHIPPED, 'utf8');
            writeFileSync(file, text.replace('assumes: [A2, A3, A4, A7]', 'assumes: [A2, A3, A7]'));
            expect(run(file).code).toBe(1);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('names the input that leaves the reaper no move, by a missing row or by guarantees that disagree', () => {
        const row = `  - id: D4
    by: reaper
    when: { reaper.listed: present, board.read: unconfirmed }
    then: keep
    because: R2
`;
        expect(() => realize(contractWith(row))).toThrow(/no row of the reaper covers: .*board\.read=unconfirmed/);
        const rule = (id: string, must: string) => `  - id: ${id}
    statement: The reaper SHALL do this.
    sources: S3
    when: { board.read: confirmed, thread.export: proved }
    must: ${must}
`;
        const next = '\nscenarios:\n';
        const both = `${rule('R98', 'keep')}${rule('R99', 'request_delete')}${next}`;
        expect(() => realize(contractWith(next, both))).toThrow(/leave the reaper no move: .*thread\.export=proved/);
    });

    it('exits 0 for the shipped contract', () => {
        const { code, text } = run(SHIPPED);
        expect(text).toContain('the decision table, with the same: deleted, whatever else happens');
        expect(code).toBe(0);
    });
});
