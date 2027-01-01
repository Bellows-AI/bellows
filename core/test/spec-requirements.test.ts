import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** The requirements contracts under `specs/`, and the checker that refuses a broken one at its line and column. */
interface Finding {
    line: number;
    col: number;
    message: string;
}
interface Contract {
    sources: { id: string; path: string }[];
    decisions: { by: string; when: Record<string, unknown>; then: string | string[] }[];
}
const { checkContract, main, readerFor } = (await import(
    /* @vite-ignore */ new URL(
        '../../plugins/dev-toolkit/skills/spec-contract/scripts/spec-requirements.mjs',
        import.meta.url
    ).href
)) as {
    checkContract: (
        text: string,
        readSource: (path: string) => string | null
    ) => { errors: Finding[]; contract: Contract | null; spans: Record<string, unknown> };
    main: (files: string[], print: (line: string) => void) => number;
    readerFor: (contractFile: string) => (path: string) => string | null;
};
/** Reads what a contract of this repository cites. */
const readRepoFile = readerFor(fileURLToPath(import.meta.url));

const pathOf = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const FIXTURE = pathOf('./fixtures/spec-requirements/valid.yaml');
const VALID = readFileSync(FIXTURE, 'utf8');
const NOTES = 'Rules\n\nThe door never opens while locked.\n';
const check = (text: string, notes = NOTES) => checkContract(text, (path) => (path === 'notes.md' ? notes : null));

/** The fixture with one text replaced, and where the replacement (or `at` inside it) starts. */
function broken(from: string, to: string, at = to) {
    expect(VALID.split(from), `"${from}" occurs once`).toHaveLength(2);
    const start = VALID.indexOf(from) + to.indexOf(at);
    const before = (VALID.slice(0, VALID.indexOf(from)) + to).slice(0, start).split('\n');
    return {
        errors: check(VALID.replace(from, () => to)).errors,
        place: { line: before.length, col: (before.at(-1) ?? '').length + 1 },
    };
}

/** What the shipped contract cites. Naming it here selects this suite when one of them changes (`npm run test:changed`). */
const CITED = ['docs/workspace.md', 'AGENTS.md', 'driver/src/reaper.ts', 'driver/src/k8s/k8s-task-volume.ts'];

describe('specs/task-volume/requirements.yaml', () => {
    const file = pathOf('../../specs/task-volume/requirements.yaml');
    const { errors, contract, spans } = checkContract(readFileSync(file, 'utf8'), readRepoFile);

    it('is valid, and every source it quotes is found', () => {
        expect(errors).toEqual([]);
        expect(Object.keys(spans)).toEqual(contract?.sources.map((source) => source.id));
        expect([...new Set(contract?.sources.map((source) => source.path))]).toEqual(CITED);
    });

    const rowsOf = (by: string) => contract?.decisions.filter((row) => row.by === by) ?? [];
    const casesOf = (by: string, input: string) => [...new Set(rowsOf(by).flatMap((row) => row.when[input]))].sort();

    it('answers a requested delete in every volume state, and accepts it only when no claim adopted the volume', () => {
        expect(casesOf('api_server', 'volume.state')).toEqual(['adopted', 'deleting', 'unclaimed']);
        const accepted = rowsOf('api_server').filter((row) => [row.then].flat().includes('accept_delete'));
        expect(accepted.map((row) => row.when)).toEqual([{ 'volume.state': 'unclaimed' }]);
    });

    it('lets the reaper decide only on what it can see', () => {
        expect(casesOf('reaper', 'reaper.listed')).toEqual(['deleting', 'present']);
        for (const row of rowsOf('reaper')) expect(row.when).not.toHaveProperty(['volume.state']);
    });
});

/** What the task delegation contract cites, in the order it cites them. */
const DELEGATION_CITED = [
    'docs/mcp.md',
    'docs/gateway.md',
    'AGENTS.md',
    'server/src/auth/task-caller.ts',
    'server/src/gateway/routes/bellows.ts',
    'server/src/db/jobs/job-store-orchestration.ts',
    'docs/api.md',
    'server/src/db/jobs/job-store-thread-refusal.ts',
];

describe('specs/task-delegation/requirements.yaml', () => {
    const file = pathOf('../../specs/task-delegation/requirements.yaml');
    const { errors, contract, spans } = checkContract(readFileSync(file, 'utf8'), readRepoFile);
    const rowsThat = (action: string) =>
        (contract?.decisions ?? []).filter((row) => [row.then].flat().includes(action)).map((row) => row.when);

    it('is valid, and every source it quotes is found', () => {
        expect(errors).toEqual([]);
        expect(Object.keys(spans)).toEqual(contract?.sources.map((source) => source.id));
        expect([...new Set(contract?.sources.map((source) => source.path))]).toEqual(DELEGATION_CITED);
    });

    it('admits only a live coordinator or task: never an agent, a subtask or a review', () => {
        expect(rowsThat('admit')).toEqual([
            {
                'call.door': 'mcp',
                'attempt.seen': 'live',
                'org.delegation': ['on', 'off'],
                'root.role': ['coordinator', 'task'],
                'attempt.kind': ['turn', 'replay'],
            },
        ]);
    });

    it('never refuses a live coordinator or task at the gate for the setting; the board refuses the calls it covers', () => {
        expect(
            rowsThat('refuse_token').filter(
                (when) =>
                    [when['org.delegation']].flat().includes('off') && [when['attempt.kind']].flat().includes('turn')
            )
        ).toEqual([]);
        const refused = rowsThat('refuse_call').filter((when) => when['org.delegation'] === 'off');
        expect(refused.map((when) => [when['caller.kind'], when['call.kind'], when['target.kind']])).toEqual([
            [['coordinator', 'task'], 'create', undefined],
            [['coordinator', 'task'], ['follow_up', 'retry'], 'task'],
            [['coordinator', 'task'], 'answer', 'task'],
        ]);
    });

    const taskWrites = rowsThat('perform').filter(
        (when) => when['caller.kind'] !== 'person' && when['call.kind'] !== 'read'
    );

    it('performs a write only for a turn still live at commit, and steers only its own subtree', () => {
        expect(taskWrites.map((when) => [when['call.kind'], when['call.target'], when['target.kind']])).toEqual([
            ['create', undefined, undefined],
            ['spawn', undefined, undefined],
            [['follow_up', 'stop', 'retry'], 'subtree', 'task'],
            [['follow_up', 'stop', 'retry'], 'subtree', 'subtask'],
            ['stop', 'subtree', 'task'],
            ['answer', 'subtree', undefined],
            ['answer', 'subtree', 'subtask'],
        ]);
        for (const when of taskWrites)
            expect(when).toMatchObject({ 'attempt.kind': 'turn', 'attempt.at_commit': 'live' });
    });

    it('shows a task only its own thread and its subtree', () => {
        const reads = rowsThat('perform').filter(
            (when) => when['caller.kind'] !== 'person' && [when['call.kind']].flat().includes('read')
        );
        expect(reads.map((when) => when['call.target'])).toEqual([['none', 'own', 'subtree']]);
        const refused = rowsThat('refuse_call').filter((when) => when['call.kind'] === 'read');
        expect(refused.map((when) => when['call.target'])).toContain('other');
    });

    it('lets a task with a repository start tasks and subtasks only on its repository, and subtasks change neither its files nor anything outside', () => {
        const starts = taskWrites.filter((when) => [when['caller.kind']].flat().includes('task'));
        expect(starts.find((when) => when['call.kind'] === 'create')).toMatchObject({ 'spawn.repo': 'in_reach' });
        expect(starts.find((when) => when['call.kind'] === 'spawn')).toMatchObject({ 'spawn.repo': 'in_reach' });
        const outOfReach = rowsThat('refuse_call').filter((when) => when['spawn.repo'] === 'out_of_reach');
        expect(outOfReach.map((when) => when['call.kind'])).toEqual(['create', 'spawn']);
        expect(rowsThat('refuse_write')).toEqual([
            { 'root.role': 'subtask', 'run.writes': 'outside' },
            { 'root.role': 'subtask', 'run.writes': 'parent_volume' },
            { 'run.writes': 'other_credential' },
        ]);
    });

    it('removes a task only together with everything below it, and never under a running one', () => {
        expect(rowsThat('remove_subtree')).toEqual([{ 'subtree.state': 'idle' }]);
    });

    it('archives and unarchives a task only along with one above it', () => {
        expect(rowsThat('archive_below')).toEqual([{ 'above.archive': 'archived' }]);
        expect(rowsThat('unarchive_below')).toEqual([{ 'above.archive': 'restored' }]);
    });

    it('answers what it could not confirm with a retry, never with a refusal or an end', () => {
        const caller = { 'caller.kind': ['coordinator', 'task'], 'attempt.kind': 'turn' };
        const unsettled = { 'attempt.at_commit': ['moving', 'unreadable'], 'user.allowed': true };
        const steer = ['follow_up', 'stop', 'retry', 'answer'];
        expect(rowsThat('ask_retry')).toEqual([
            { 'call.door': 'mcp', 'attempt.seen': ['moving', 'unreadable'], 'org.delegation': ['on', 'off'] },
            { 'call.door': 'mcp', 'org.delegation': 'unreadable' },
        ]);
        expect(rowsThat('answer_unavailable')).toEqual([
            {
                ...caller,
                'attempt.kind': ['turn', 'replay'],
                'call.kind': 'read',
                'call.target': 'unconfirmed',
            },
            { ...caller, ...unsettled, 'call.kind': 'create', 'spawn.repo': 'in_reach', 'tree.room': 'free' },
            { ...caller, ...unsettled, 'call.kind': 'spawn', 'spawn.repo': 'in_reach', 'tree.room': 'free' },
            { ...caller, 'call.kind': steer, 'call.target': 'unconfirmed' },
            {
                ...caller,
                'attempt.at_commit': 'live',
                'call.kind': 'answer',
                'call.target': 'subtree',
                'user.allowed': true,
                'question.state': 'unreadable',
            },
            { ...caller, ...unsettled, 'call.kind': steer, 'call.target': 'subtree' },
        ]);
        const unfinished = { 'run.unfinished': true };
        expect(rowsThat('look_again')).toEqual([
            { ...unfinished, 'root.role': 'subtask', 'above.stop': 'none', 'asker.run': 'unconfirmed' },
            { ...unfinished, 'above.stop': 'unconfirmed' },
        ]);
    });

    it('stops a run only for a stop above it, or a subtask whose caller ended', () => {
        expect(rowsThat('stop_below')).toEqual([
            { 'above.stop': 'asked', 'run.unfinished': true },
            { 'root.role': 'subtask', 'above.stop': 'none', 'asker.run': 'ended', 'run.unfinished': true },
        ]);
    });
});

describe('checkContract', () => {
    it('accepts the fixture and says where its quote is', () => {
        const { errors, contract, spans } = check(VALID);
        expect(errors).toEqual([]);
        expect(contract).not.toBeNull();
        expect(spans).toEqual({ S1: { path: 'notes.md', line: 3, col: 10 } });
    });

    it.each([
        ['a duplicate id', 'id: D2', 'id: D1', 'D1', 'duplicate id D1, first used on line 50'],
        ['a duplicate field', 'by: bell', 'by: bell\n    by: motor', 'by: motor', 'Map keys must be unique'],
        ['a dangling source', 'sources: [S1]', 'sources: [S9]', 'S9', '"S9" is not defined in sources'],
        ['a dangling assumption', 'assumes: A1', 'assumes: A9', 'A9', '"A9" is not defined in assumptions'],
        [
            'a reference of the wrong kind',
            'after: [bolt_jams]',
            'after: [A1]',
            'A1',
            'not defined in events or actions',
        ],
        ['a scenario of no guarantee', 'id: R1.S1', 'id: R7.S1', 'R7.S1', 'R7 is not defined in guarantees'],
        ['an undefined input', 'when: { door.locked: false }', 'when: { door.shut: false }', 'door.shut', 'inputs'],
        [
            'an operator',
            'when: { door.locked: false }',
            'when: { door.locked: "!= true" }',
            '"!=',
            'unsupported expression',
        ],
        [
            'a nested condition',
            'when: { door.locked: false }',
            'when: { door.locked: { not: true } }',
            '{ not',
            'unsupported expression',
        ],
        [
            'a condition as text',
            'when: { door.locked: false }',
            'when: door.locked or open',
            'door',
            'unsupported expression',
        ],
        [
            'a value the input does not have',
            'door.state: [open, closed]',
            'door.state: [open, ajar]',
            'ajar',
            'one of open, closed',
        ],
        [
            'another actor’s action',
            'then: [turn, wait]',
            'then: [turn, ring]',
            'ring',
            'an action of the bell, not the motor',
        ],
        ['an unknown field', 'today: Any time.', 'now: Any time.', 'now', 'unknown field "now"'],
        ['enum values that are no list', 'values: [open, closed]', 'values: open', 'open', 'values must be a list'],
        ['a bad id', 'id: A1', 'id: first', 'first', 'id must match'],
        ['another format', 'format: 1', 'format: 2', '2', 'format must be 1'],
        ['an invented review state', 'review: pending', 'review: probably', 'probably', 'must be pending or approved'],
        ['a statement with no SHALL', 'SHALL NOT turn', 'does not turn', '', 'must say SHALL'],
        [
            'a quote its source lacks',
            'quote: never opens',
            'quote: always opens',
            'always',
            'does not contain this quote',
        ],
        ['a source that is no file', 'path: notes.md', 'path: gone.md', 'gone.md', 'is not a file'],
    ])('refuses %s where it stands', (...row) => {
        const [, from, to, at, message] = row;
        const { errors, place } = broken(from, to, at);
        const found = errors.find((error) => error.message.includes(message));
        expect(found, JSON.stringify(errors)).toBeDefined();
        // A statement is reported at its own start, which the replaced words do not mark.
        if (at !== '') expect(found).toMatchObject(place);
        expect(found?.line).toBe(place.line);
    });

    it('refuses a missing field and an open question nobody points at', () => {
        expect(broken('    quote: never opens while locked\n', '').errors).toMatchObject([
            { line: 8, message: 'S1: quote is missing' },
        ]);
        expect(broken('    open: U1\n', '').errors[0]?.message).toContain('U1: no entry names it in open');
    });

    const DECIDED = VALID.replace('today: Any time.', 'today: Any time.\n    decided: One minute.');

    it('takes a decided question as a source, and refuses it in open', () => {
        const cited = DECIDED.replace('sources: [S1]', 'sources: [S1, U1]').replace('    open: U1\n', '');
        expect(check(cited).errors).toEqual([]);
        expect(check(DECIDED).errors).toMatchObject([{ line: 60, col: 11, message: 'D2.open: U1 is decided' }]);
    });

    it('refuses an open question as a source', () => {
        expect(broken('sources: [S1]', 'sources: [S1, U1]', 'U1')).toMatchObject({
            errors: [{ message: 'R1.sources: U1 is not decided' }],
        });
    });

    it('refuses a quote its source holds twice', () => {
        expect(check(VALID, NOTES + NOTES).errors[0]?.message).toContain('contains this quote more than once');
    });

    it('answers no contract for a broken one', () => {
        expect(check(VALID.replace('id: D2', 'id: D1')).contract).toBeNull();
        expect(check('').contract).toBeNull();
        expect(check('- a list').contract).toBeNull();
    });
});

describe('the command', () => {
    const run = (...files: string[]) => {
        const lines: string[] = [];
        return { code: main(files, (line) => lines.push(line)), text: lines.join('\n') };
    };

    it('lists the review state and the decisions of the shipped contract', () => {
        const { code, text } = run(pathOf('../../specs/task-volume/requirements.yaml'));
        expect(code).toBe(0);
        expect(text).toMatch(/revision \d+ is valid, review (pending|approved)/);
        expect(text).toContain('decided U1: ');
    });

    it('accepts every contract under specs/', () => {
        const files = readdirSync(pathOf('../../specs'))
            .map((dir) => pathOf(`../../specs/${dir}/requirements.yaml`))
            .filter((file) => existsSync(file));
        expect(files.length).toBeGreaterThan(1);
        expect(run(...files).code).toBe(0);
    });

    it('lists the questions still open', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'spec-requirements-')), 'open.yaml');
        const cites = VALID.replace('path: notes.md', 'path: AGENTS.md');
        writeFileSync(file, cites.replace('never opens while locked', 'Under initial construction'));
        const { code, text } = run(file);
        expect(code).toBe(0);
        expect(text).toContain('open U1: How long may an unlocked door wait?');
    });

    it('exits 1 with file:line:col on a broken contract, and 2 when there is nothing to read', () => {
        // The fixture cites notes.md, which this repository does not have.
        expect(run(FIXTURE)).toEqual({
            code: 1,
            text: `${FIXTURE}:9:11: error: S1: notes.md is not a file of this repository`,
        });
        expect(run().code).toBe(2);
        expect(run(`${FIXTURE}.none`).code).toBe(2);
    });

    it('reads only files of the repository', () => {
        expect(readRepoFile('docs')).toBeNull();
        expect(readRepoFile('../outside.md')).toBeNull();
        expect(readRepoFile('/etc/hosts')).toBeNull();
    });
});
