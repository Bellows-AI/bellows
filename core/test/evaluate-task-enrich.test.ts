import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * `enrich.mjs` asks GitHub about the pull request a board task published and writes the
 * `enrichment` block the extractor reads. In-process: the `gh` runner is injected with canned,
 * anonymized answers, so no network and no `gh` binary is involved.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const EVIDENCE = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence');
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures');
const INPUT = join(FIXTURES, 'evidence', 'board-delivered-after-failed-run.json');
const INTERRUPTION_INPUT = join(FIXTURES, 'evidence', 'board-interruption-and-question-wait.json');

const lib = (await import(new URL(`file://${join(EVIDENCE, 'enrich.mjs')}`).href)) as any;
const { extractBoard } = (await import(new URL(`file://${join(EVIDENCE, 'extract.mjs')}`).href)) as any;

const canned = (name: string) => readFileSync(join(FIXTURES, 'enrich', name), 'utf8');
const investigate = () => JSON.parse(readFileSync(INPUT, 'utf8'));

type Call = string[];
/** A `gh` runner answering `pr view` and `api .../comments`; every call is recorded. */
const runner = (view: string, comments = canned('comments.json')) => {
    const calls: Call[] = [];
    const run = (args: string[]) => {
        calls.push(args);
        if (args[0] === 'pr') return view;
        if (args[0] === 'api') return comments;
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };
    return { run, calls };
};
const failing = (message: string) => () => {
    throw new Error(message);
};

describe('enrich.mjs reads the pull request through gh', () => {
    it('asks for the documented fields and the paginated line comments', () => {
        const { run, calls } = runner(canned('view-merged-human.json'));
        lib.enrich(investigate(), run);
        expect(calls).toEqual([
            [
                'pr',
                'view',
                'https://example.com/example-org/example-repo/pull/7',
                '--json',
                'state,mergedAt,closedAt,mergedBy,commits,reviews',
            ],
            ['api', 'repos/example-org/example-repo/pulls/7/comments', '--paginate'],
        ]);
    });

    it('a PR merged by a person: merged, mergedAt, human', () => {
        const out = lib.enrich(investigate(), runner(canned('view-merged-human.json')).run);
        expect(out.enrichment.pr).toMatchObject({
            state: 'merged',
            mergedAt: '2030-01-01T14:00:00.000Z',
            mergedBy: 'human',
        });
    });

    it('a PR merged by a bot account is automation', () => {
        const out = lib.enrich(investigate(), runner(canned('view-merged-bot.json')).run);
        expect(out.enrichment.pr.mergedBy).toBe('automation');
    });

    it('an open PR has no mergedAt or mergedBy', () => {
        const out = lib.enrich(investigate(), runner(canned('view-open.json')).run);
        expect(out.enrichment.pr.state).toBe('open');
        expect(out.enrichment.pr.mergedAt).toBeNull();
        expect(out.enrichment.pr.mergedBy).toBeNull();
    });

    it('a PR closed without merging is closed, not merged', () => {
        const out = lib.enrich(investigate(), runner(canned('view-closed.json')).run);
        expect(out.enrichment.pr).toMatchObject({ state: 'closed', mergedAt: null, mergedBy: null });
    });

    it('a closed PR carries its close time; a merged or open one has none', () => {
        expect(lib.enrich(investigate(), runner(canned('view-closed.json')).run).enrichment.pr.closedAt).toBe(
            '2030-01-01T15:00:00.000Z'
        );
        for (const f of ['view-merged-human.json', 'view-open.json']) {
            expect(lib.enrich(investigate(), runner(canned(f)).run).enrichment.pr.closedAt).toBeNull();
        }
    });

    it('commits carry the sha and the committed date, in time order', () => {
        const out = lib.enrich(investigate(), runner(canned('view-merged-human.json')).run);
        expect(out.enrichment.commits).toEqual([
            { sha: '1111111111111111111111111111111111111111', at: '2030-01-01T10:30:00.000Z' },
            { sha: '3333333333333333333333333333333333333333', at: '2030-01-01T12:45:00.000Z' },
            { sha: '2222222222222222222222222222222222222222', at: '2030-01-01T13:10:00.000Z' },
        ]);
    });

    it('review comments are line comments and review bodies, each human or automation, with text and path, by time', () => {
        const out = lib.enrich(investigate(), runner(canned('view-merged-human.json')).run);
        expect(out.enrichment.pr.reviewComments).toEqual([
            { at: '2030-01-01T12:40:00.000Z', actor: 'human', text: 'Please split this up.', path: null },
            { at: '2030-01-01T12:41:00.000Z', actor: 'human', text: 'Rename this.', path: 'src/example.ts' },
            {
                at: '2030-01-01T12:42:00.000Z',
                actor: 'automation',
                text: 'Automated lint hint.',
                path: 'src/example.ts',
            },
        ]);
    });

    it('a comment text is capped and its email addresses are masked', () => {
        const long = `mail someone@example.org about ${'x'.repeat(5000)}`;
        const comments = JSON.stringify([
            { body: long, path: 'a.ts', created_at: '2030-01-01T12:50:00Z', user: { login: 'x', type: 'User' } },
        ]);
        const out = lib.enrich(investigate(), runner(canned('view-open.json'), comments).run);
        const comment = out.enrichment.pr.reviewComments.find((c: { path: string | null }) => c.path === 'a.ts');
        expect(comment.text.length).toBe(4000);
        expect(comment.text).toMatch(/^mail <email> about x/);
    });

    it('a paginated answer (several JSON arrays back to back) is read whole, even with brackets in a body', () => {
        const page = (id: number, body: string) =>
            JSON.stringify([{ id, body, created_at: '2030-01-01T12:50:00Z', user: { login: 'x', type: 'User' } }]);
        const comments = `${page(1, 'see ] [ here')}${page(2, 'two')}\n`;
        const out = lib.enrich(investigate(), runner(canned('view-open.json'), comments).run);
        // Two line comments from the pages; the approving review has no body and is not a comment.
        expect(out.enrichment.pr.reviewComments).toHaveLength(3);
    });

    it('the input is otherwise returned unchanged, and an old enrichment block is replaced', () => {
        const input = investigate();
        const out = lib.enrich(input, runner(canned('view-merged-human.json')).run);
        const { enrichment: before, ...rest } = input;
        const { enrichment, ...outRest } = out;
        expect(outRest).toEqual(rest);
        expect(before.commits).toBeDefined();
        expect(Object.keys(enrichment).sort()).toEqual(['commits', 'pr']);
    });

    it('writes no login, name, avatar, email or commit message anywhere', () => {
        const out = JSON.stringify(lib.enrich(investigate(), runner(canned('view-merged-human.json')).run).enrichment);
        for (const leak of [
            'reviewer-a',
            'Reviewer A',
            'dev-a',
            'Dev A',
            'lint-helper',
            'example.com',
            'avatar',
            'private body',
            'feat:',
        ]) {
            expect(out, leak).not.toContain(leak);
        }
        const bot = JSON.stringify(lib.enrich(investigate(), runner(canned('view-merged-bot.json')).run).enrichment);
        expect(bot).not.toContain('merge-bot');
    });
});

describe('enrich.mjs without a publication', () => {
    it('prints the input with an empty enrichment and never calls gh', () => {
        const { run, calls } = runner(canned('view-merged-human.json'));
        const input = JSON.parse(readFileSync(INTERRUPTION_INPUT, 'utf8'));
        const out = lib.enrich(input, run);
        expect(out.enrichment).toEqual({});
        expect(calls).toEqual([]);
        expect(out.data).toEqual(input.data);
    });
});

describe('enrich.mjs treats a failing or empty answer as inconclusive', () => {
    const cases: [string, (args: string[]) => string][] = [
        ['gh exits non-zero', failing('gh: HTTP 502')],
        ['gh prints nothing', () => ''],
        ['gh prints text that is not JSON', () => 'rate limited'],
        ['the view carries no state', () => '{}'],
        ['the view has an unknown state', () => JSON.stringify({ state: 'DRAFTING', commits: [], reviews: [] })],
        ['a merged PR has no mergedAt', () => JSON.stringify({ state: 'MERGED', commits: [], reviews: [] })],
        [
            'a merged PR has no mergedBy',
            () => JSON.stringify({ state: 'MERGED', mergedAt: '2030-01-01T14:00:00Z', commits: [], reviews: [] }),
        ],
        ['the commits are missing', () => JSON.stringify({ state: 'OPEN', reviews: [] })],
        [
            'a commit has no committed date',
            () => JSON.stringify({ state: 'OPEN', commits: [{ oid: 'abc' }], reviews: [] }),
        ],
    ];
    it.each(cases)('%s: throws with a reason and returns nothing', (_name, run) => {
        expect(() => lib.enrich(investigate(), run)).toThrow(/\S/);
    });

    it('a comments call that fails or is empty is inconclusive too', () => {
        const view = canned('view-open.json');
        expect(() => lib.enrich(investigate(), (a: string[]) => (a[0] === 'pr' ? view : ''))).toThrow(/comments/);
        expect(() =>
            lib.enrich(investigate(), (a: string[]) => {
                if (a[0] === 'pr') return view;
                throw new Error('gh: not found');
            })
        ).toThrow(/not found/);
    });

    it('an empty comment list is a valid answer: no review comments', () => {
        const out = lib.enrich(investigate(), runner(canned('view-open.json'), '[]').run);
        expect(out.enrichment.pr.reviewComments).toEqual([
            { at: '2030-01-01T12:40:00.000Z', actor: 'human', text: 'Please split this up.', path: null },
        ]);
    });
});

describe('enrich.mjs main', () => {
    it('prints the enriched JSON and exits 0', () => {
        const r = lib.main([INPUT], { run: runner(canned('view-merged-human.json')).run });
        expect(r.code).toBe(0);
        expect(r.stderr).toBe('');
        expect(JSON.parse(r.stdout).enrichment.pr.state).toBe('merged');
    });

    it('a gh failure exits non-zero with the reason and prints no output', () => {
        const r = lib.main([INPUT], { run: failing('gh: HTTP 502') });
        expect(r.code).not.toBe(0);
        expect(r.stdout).toBe('');
        expect(r.stderr).toContain('HTTP 502');
    });

    it('usage and unreadable input exit 2 with no output', () => {
        for (const argv of [[], ['a', 'b'], [join(FIXTURES, 'enrich', 'missing.json')]]) {
            const r = lib.main(argv, { run: failing('never called') });
            expect(r.code).toBe(2);
            expect(r.stdout).toBe('');
        }
    });

    it('the enriched output feeds the extractor: delivery and per-run commits are measured', () => {
        const r = lib.main([INPUT], { run: runner(canned('view-merged-human.json')).run });
        const doc = extractBoard(JSON.parse(r.stdout));
        expect(doc.delivery.prState).toEqual({ state: 'measured', value: 'merged' });
        expect(doc.delivery.mergedBy).toEqual({ state: 'measured', value: 'human' });
        expect(doc.runs.map((x: any) => x.newCommit.value)).toEqual([true, false, true]);
        expect(doc.delivery.outsideRunCommits).toEqual({ state: 'measured', value: 1 });
    });

    it('review comment events carry the comment text and file for the review-finding lane', () => {
        const r = lib.main([INPUT], { run: runner(canned('view-merged-human.json')).run });
        const events = extractBoard(JSON.parse(r.stdout)).events.filter((e: any) => e.type === 'review_comment');
        expect(events.map((e: any) => e.detail)).toEqual([
            { text: 'Please split this up.' },
            { text: 'Rename this.', path: 'src/example.ts' },
            { text: 'Automated lint hint.', path: 'src/example.ts' },
        ]);
    });
});
