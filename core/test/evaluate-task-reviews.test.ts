import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * The evaluate-task review-finding lane: collect.mjs lists the review rounds a task received (Codex
 * reads, reviewer subagents, named reviewers, GitHub comments) from synthetic transcripts and an
 * evidence document; the judge's labels are checked against them; aggregate.mjs counts the classes
 * over tasks and names the recurring ones.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const DIR = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'reviews');
const load = async (file: string) => import(pathToFileURL(join(DIR, file)).href);
const { collect, main: collectCli } = await load('collect.mjs');
const { aggregate, markdown, main: aggregateCli } = await load('aggregate.mjs');
const { CLASSES, SOURCES, checkLabelSet } = await load('lib.mjs');
const json = (file: string) => JSON.parse(readFileSync(join(DIR, file), 'utf8'));

type Entry = Record<string, unknown>;
const T = (m: number) => `2030-01-01T10:${String(m).padStart(2, '0')}:00.000Z`;
const use = (m: number, id: string, name: string, input: object): Entry => ({
    type: 'assistant',
    timestamp: T(m),
    message: { content: [{ type: 'tool_use', id, name, input }] },
});
const result = (m: number, id: string, content: unknown, extra: Entry = {}): Entry => ({
    type: 'user',
    timestamp: T(m),
    ...extra,
    message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
});
const jsonl = (entries: Entry[]) => `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;

const S = '/scratch';
const localSession = jsonl([
    use(1, 'c1', 'Bash', {
        command: `codex exec -C /w -s read-only -o ${S}/codex-plan-1-r1.out - < ${S}/codex-plan-1-r1.md`,
    }),
    result(1, 'c1', 'Command running in background with ID: b1.'),
    use(2, 'c2', 'Bash', { command: `cat ${S}/codex-plan-1-r1.out` }),
    result(2, 'c2', '1. blocker — step 2: the read treats a timeout as gone.'),
    use(3, 'c3', 'Read', { file_path: `${S}/codex-code-1-r1.out` }),
    result(3, 'c3', [{ type: 'text', text: 'No blockers.\n\nNitpicks:\n1. nitpick — style — `a.ts:3`: rename x.' }]),
    use(4, 'c4', 'Read', { file_path: `${S}/codex-code-1-r1.out` }),
    result(4, 'c4', [{ type: 'text', text: 'No blockers.\n\nNitpicks:\n1. nitpick — style — `a.ts:3`: rename x.' }]),
    use(5, 'w1', 'Bash', { command: `until [ -s ${S}/codex-code-1-r2.out ]; do sleep 5; done` }),
    result(5, 'w1', 'Command running in background with ID: b2. Output is being written to: /tmp/b2.output'),
    use(5, 'c5', 'Bash', { command: `cat ${S}/codex-code-1-r2.out` }),
    result(5, 'c5', 'No blockers.'),
    use(6, 'c6', 'Bash', { command: `cat ${S}/codex-code-1-r3.out` }),
    result(6, 'c6', 'cat: no such file'),
    use(7, 'r1', 'Agent', { subagent_type: 'dt:reviewer', description: 'Review the diff', prompt: '…' }),
    result(7, 'r1', [{ type: 'text', text: 'BLOCKER: missing test for the empty list.' }]),
    use(8, 'n1', 'Bash', { command: 'factory-control review-result sec-1' }),
    result(8, 'n1', JSON.stringify({ done: false, verdict: 'none', findings: [] })),
    use(9, 'n2', 'Bash', { command: 'factory-control review-result sec-1' }),
    result(9, 'n2', JSON.stringify({ done: true, verdict: 'blockers', findings: ['a.ts: token logged at info'] })),
    { ...use(10, 's1', 'Read', { file_path: `${S}/codex-code-9-r1.out` }), isSidechain: true },
    result(10, 's1', 'sidechain words', { isSidechain: true }),
]);
// The c6 result is an error: give it the is_error flag the tool would.
const localWithError = localSession.replace(
    '"tool_use_id":"c6","content":"cat: no such file"',
    '"tool_use_id":"c6","content":"cat: no such file","is_error":true'
);

const ASYNC = 'Async agent launched successfully.\nagentId: a2 (internal ID)';
const hostedMain = jsonl([
    use(1, 'h1', 'Agent', { subagent_type: 'reviewer', description: 'Review against spec', prompt: '…' }),
    result(1, 'h1', [{ type: 'text', text: ASYNC.replace('a2', 'a1') }], { toolUseResult: { agentId: 'a1' } }),
    use(2, 'h2', 'Agent', { subagent_type: 'reviewer', description: 'Second look', prompt: '…' }),
    result(2, 'h2', [{ type: 'text', text: ASYNC }]),
    {
        type: 'user',
        timestamp: T(3),
        message: {
            content: '<task-notification>\n<task-id>a2</task-id>\n<result>No blockers.</result>\n</task-notification>',
        },
    },
    use(4, 'h3', 'Agent', { subagent_type: 'reviewer', description: 'Lost one', prompt: '…' }),
    result(4, 'h3', [{ type: 'text', text: ASYNC.replace('a2', 'a3') }]),
]);
const hostedAgent = jsonl([
    { type: 'user', isSidechain: true, agentId: 'a1', timestamp: T(1), message: { content: 'review it' } },
    {
        ...use(2, 'x1', 'SubagentHandback', { message: '1. blocker: docker-only change, kubernetes path missing.' }),
        isSidechain: true,
        agentId: 'a1',
    },
]);

const evidence = {
    events: [
        {
            seq: 4,
            at: T(20),
            type: 'review_comment',
            actor: 'automation',
            detail: { text: 'P1: this swallows the 502.', path: 'b.ts' },
            evidence: ['enrichment:pr/reviewComment#0'],
        },
        {
            seq: 5,
            at: T(21),
            type: 'review_comment',
            actor: 'human',
            detail: {},
            evidence: ['enrichment:pr/reviewComment#1'],
        },
    ],
};

const localRounds = () => collect({ task: 'local-1', transcripts: [{ file: 'session.jsonl', raw: localWithError }] });
const hostedRounds = () =>
    collect({
        task: 'hosted-1',
        evidence,
        transcripts: [
            { file: 'main.jsonl', raw: hostedMain },
            { file: 'main.agent-a1.jsonl', raw: hostedAgent },
        ],
    });

describe('collect.mjs lists review rounds', () => {
    it('reads Codex rounds from the .out reads, once per file and words, never the exec call, an error or a sidechain', () => {
        const codex = localRounds().rounds.filter((r: { source: string }) => r.source === 'codex');
        expect(
            codex.map((r: { stage: string; round: number; text: string }) => [r.stage, r.round, r.text.slice(0, 12)])
        ).toEqual([
            ['plan', 1, '1. blocker —'],
            ['code', 1, 'No blockers.'],
            ['code', 2, 'No blockers.'],
        ]);
        expect(codex[0].evidence).toEqual(['tx:session.jsonl:3', 'tx:session.jsonl:4']);
    });

    it('takes a synchronous reviewer subagent result and the last finished named review per key', () => {
        const { rounds } = localRounds();
        expect(
            rounds.filter((r: { source: string }) => r.source === 'subagent').map((r: { text: string }) => r.text)
        ).toEqual(['BLOCKER: missing test for the empty list.']);
        const named = rounds.filter((r: { source: string }) => r.source === 'named_reviewer');
        expect(named).toHaveLength(1);
        expect(named[0]).toMatchObject({ name: 'sec-1', text: 'verdict: blockers\na.ts: token logged at info' });
    });

    it('an async reviewer is read from its own stream, else its notification; one with neither is unmeasured', () => {
        const doc = hostedRounds();
        const sub = doc.rounds.filter((r: { source: string }) => r.source === 'subagent');
        expect(sub.map((r: { name: string; text: string | null }) => [r.name, r.text])).toEqual([
            ['Review against spec', '1. blocker: docker-only change, kubernetes path missing.'],
            ['Second look', 'No blockers.'],
            ['Lost one', null],
        ]);
        expect(sub[0].evidence).toEqual(['tx:main.jsonl:1', 'tx:main.agent-a1.jsonl:2']);
        expect(doc.unmeasured).toEqual([
            {
                source: 'github',
                reason: 'review comments without text (evidence enriched before comment text was kept)',
            },
            { source: 'subagent', reason: `${sub[2].ref}: the reviewer agent left no report in the transcripts given` },
        ]);
    });

    it('GitHub comments with words are rounds citing their event; refs follow time order', () => {
        const doc = hostedRounds();
        const gh = doc.rounds.filter((r: { source: string }) => r.source === 'github');
        expect(gh).toEqual([
            {
                ref: 'round:3',
                source: 'github',
                stage: 'code',
                round: null,
                name: 'automation',
                path: 'b.ts',
                at: T(20),
                text: 'P1: this swallows the 502.',
                evidence: ['event:4'],
            },
        ]);
        expect(doc.rounds.map((r: { ref: string }) => r.ref)).toEqual(['round:0', 'round:1', 'round:2', 'round:3']);
        expect(doc.bySource).toEqual({ codex: 0, subagent: 3, named_reviewer: 0, github: 1 });
    });

    it('a call repeated in a resumed attempt file is one round', () => {
        const twice = collect({
            task: 'local-1',
            transcripts: [
                { file: 'a1.jsonl', raw: localWithError },
                { file: 'a2.jsonl', raw: localWithError },
            ],
        });
        expect(twice.bySource).toEqual(localRounds().bySource);
    });

    it('a source with nothing given is unmeasured, never an empty success', () => {
        expect(collect({ task: 't' }).unmeasured.map((u: { source: string }) => u.source)).toEqual([...SOURCES]);
    });

    it('the CLI reads files, needs a task, and exits 2 on usage or unreadable input', () => {
        const files: Record<string, string> = {
            '/x/session.jsonl': localWithError,
            '/x/ev.json': JSON.stringify(evidence),
        };
        const read = (f: string) => {
            if (!(f in files)) throw new Error(`ENOENT ${f}`);
            return files[f];
        };
        const ok = collectCli(['--task', 'local-1', '--evidence', '/x/ev.json', '/x/session.jsonl'], read);
        expect(ok.code).toBe(0);
        expect(JSON.parse(ok.out).rounds[0].evidence[0]).toBe('tx:session.jsonl:3');
        for (const argv of [
            [],
            ['/x/session.jsonl'],
            ['--task', 't', '/x/missing.jsonl'],
            ['--task', 't', '--bogus'],
        ]) {
            const r = collectCli(argv, read);
            expect(r.code).toBe(2);
            expect(r.out).toBe('');
        }
    });
});

describe('taxonomy, label schema and label check', () => {
    const taxonomy = json('taxonomy.v1.json');

    it('defines every class with a definition, a rule and where to address it, and the scales', () => {
        expect(taxonomy.version).toBe(1);
        expect(taxonomy.classes.map((c: { code: string }) => c.code)).toEqual([...CLASSES]);
        for (const c of taxonomy.classes)
            for (const k of ['definition', 'rule', 'address']) expect(c[k].length).toBeGreaterThan(3);
        expect(taxonomy.severity.values.map((v: { value: string }) => v.value)).toEqual(['blocker', 'nit', 'unknown']);
        expect(taxonomy.outcome.values.map((v: { value: string }) => v.value)).toEqual([
            'fixed',
            'rejected',
            'deferred',
            'unknown',
        ]);
        expect(json('label.schema.v1.json').properties.findings.items.properties.class.enum).toEqual([...CLASSES]);
    });

    type Finding = {
        round: string;
        summary: string;
        class: string;
        severity: string;
        outcome: string;
        confidence: number;
        path?: string;
    };
    const goodLabels = (): { schemaVersion: number; task: string; clean: string[]; findings: Finding[] } => ({
        schemaVersion: 1,
        task: 'hosted-1',
        clean: ['round:1'],
        findings: [
            {
                round: 'round:0',
                summary: 'docker-only change',
                class: 'executor_parity',
                severity: 'blocker',
                outcome: 'fixed',
                confidence: 0.9,
            },
            {
                round: 'round:3',
                summary: 'swallows the 502',
                class: 'error_handling',
                severity: 'nit',
                outcome: 'rejected',
                confidence: 0.7,
                path: 'b.ts',
            },
        ],
    });

    it('a sound label set validates and checks clean', () => {
        const validate = new Ajv2020({ strict: true }).compile(json('label.schema.v1.json'));
        expect(validate(goodLabels()), JSON.stringify(validate.errors)).toBe(true);
        expect(checkLabelSet(goodLabels(), hostedRounds())).toEqual([]);
    });

    it('rejects a skipped round, a round without text, a clean round with findings and out-of-scale values', () => {
        const bad = goodLabels();
        bad.clean = ['round:2', 'round:0'];
        bad.findings[1] = { ...(bad.findings[1] as Finding), round: 'round:9', class: 'nope', confidence: 0.3 };
        const problems = checkLabelSet(bad, hostedRounds()).join('\n');
        expect(problems).toMatch(/clean round round:2 is not a round with text/);
        expect(problems).toMatch(/round round:0 is also listed clean/);
        expect(problems).toMatch(/round round:9 is not a round with text/);
        expect(problems).toMatch(/class nope/);
        expect(problems).toMatch(/round round:1 has no finding and is not listed clean/);
        expect(problems).toMatch(/round round:3 has no finding/);
    });
});

describe('aggregate.mjs counts classes over tasks and names the recurring ones', () => {
    const rounds = (task: string, n: number, source = 'codex') => ({
        schemaVersion: 1,
        task,
        rounds: Array.from({ length: n }, (_, i) => ({
            ref: `round:${i}`,
            source,
            text: 'words',
            evidence: ['tx:f:1'],
        })),
        bySource: {},
        unmeasured: [],
    });
    const finding = (round: string, cls: string, severity = 'blocker', outcome = 'fixed') => ({
        round,
        summary: `${cls} finding`,
        class: cls,
        severity,
        outcome,
        confidence: 0.8,
    });
    const tasks = () => [
        {
            rounds: rounds('t-b', 2),
            labels: { schemaVersion: 1, task: 't-b', clean: ['round:1'], findings: [finding('round:0', 'test_gap')] },
        },
        {
            rounds: rounds('t-a', 1, 'subagent'),
            labels: {
                schemaVersion: 1,
                task: 't-a',
                clean: [],
                findings: [
                    finding('round:0', 'test_gap', 'nit', 'rejected'),
                    finding('round:0', 'style', 'nit', 'unknown'),
                ],
            },
        },
        { rounds: rounds('t-c', 1), labels: null },
    ];

    it('ranks classes by tasks, counts severity, outcome and source, and marks patterns', () => {
        const a = aggregate(tasks());
        expect(a.tasks).toEqual({ withRounds: 3, labelled: 2, unlabelled: ['t-c'] });
        expect(a.patterns).toEqual(['test_gap']);
        expect(a.classes.map((c: { class: string; tasks: number }) => [c.class, c.tasks])).toEqual([
            ['test_gap', 2],
            ['style', 1],
        ]);
        expect(a.classes[0]).toMatchObject({
            findings: 2,
            blockers: 1,
            fixed: 1,
            rejected: 1,
            deferred: 0,
            bySource: { codex: 1, subagent: 1 },
        });
        expect(a.classes[0].examples.map((e: { task: string }) => e.task)).toEqual(['t-b', 't-a']);
        expect(a.rounds).toEqual({ bySource: { codex: 3, subagent: 1, named_reviewer: 0, github: 0 }, clean: 1 });
        expect(a.noise.subagent).toEqual({
            findings: 2,
            rejected: 1,
            rejectedShare: { state: 'measured', value: 0.5 },
        });
        expect(a.noise.github.rejectedShare.state).toBe('unmeasured');
        expect(aggregate(tasks(), { minTasks: 3 }).patterns).toEqual([]);
    });

    it('is order-independent and stops on an unsound label set', () => {
        expect(aggregate(tasks().reverse())).toEqual(aggregate(tasks()));
        const [first, ...rest] = tasks();
        const broken = [{ ...first, labels: { ...first!.labels!, clean: [] } }, ...rest];
        expect(() => aggregate(broken)).toThrow(/t-b.*unsound[\s\S]*round:1 has no finding/);
    });

    it('the markdown names each pattern with where to address it and its examples', () => {
        const md = markdown(aggregate(tasks()));
        expect(md).toContain('### test_gap — 2 tasks, 2 findings, 1 blockers');
        expect(md).toContain('Address: the test-first step');
        expect(md).toContain('- t-b round:0 (codex, blocker): test_gap finding');
        expect(md).toContain('| subagent | 1 | 2 | 1 | 0.5 |');
    });

    it('the CLI pairs rounds and labels files in a directory and exits 2 on bad usage', () => {
        const files: Record<string, string> = {};
        for (const t of tasks()) {
            files[`/d/${t.rounds.task}.rounds.json`] = JSON.stringify(t.rounds);
            if (t.labels) files[`/d/${t.rounds.task}.labels.json`] = JSON.stringify(t.labels);
        }
        const io = { read: (f: string) => files[f], list: () => Object.keys(files).map((f) => f.slice(3)) };
        const r = aggregateCli(['/d', '--format', 'md'], io);
        expect(r.code).toBe(0);
        expect(r.out).toContain('unlabelled 1');
        for (const argv of [[], ['/d', '--min-tasks', '0'], ['/d', '--format', 'xml'], ['/d', 'extra']])
            expect(aggregateCli(argv, io).code).toBe(2);
    });
});
