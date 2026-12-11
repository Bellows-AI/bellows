import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * `judge/bundle.mjs` assembles one task's judge inputs. In-process: the one runner that reaches
 * `bellows`, `linear` and `gh` is a fake answering canned, anonymized output, so no CLI or network
 * is involved and no process is spawned.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const JUDGE = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'judge');
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures');
const load = async (f: string) => (await import(new URL(`file://${join(JUDGE, f)}`).href)) as any;
const bundle = await load('bundle.mjs');
const { digest } = await load('digest.mjs');
const { checkDims } = await load('check-dims.mjs');
const { score } = await load('../dimensions/score.mjs');

const fixture = (name: string) => readFileSync(join(FIXTURES, 'judge', name), 'utf8');
const TRANSCRIPT = bundle.transcriptOf(fixture('read-envelope.txt')).text as string;
/** A `job read --json` answer carrying `text`, in the real envelope shape. */
const envelope = (text: string) =>
    JSON.stringify({
        ok: true,
        data: { segments: [{ offset: '0', gapBefore: '0', state: 'ok', text }], nextCursor: null },
    });
const MAIN = '3f9c2a10-7b1e-4c55-9d2a-0e5b6c7d8e9f';
const investigate = (command = '/factory-fix ABC-123') => {
    const input = JSON.parse(readFileSync(join(FIXTURES, 'evidence', 'board-delivered-after-failed-run.json'), 'utf8'));
    input.data.thread.find((r: any) => r.id === 'run-a1').command = command;
    return input;
};
const withoutPr = (input: any) => {
    for (const r of input.data.thread) r.publication = null;
    return input;
};

type Answers = { linear?: () => string; transcript?: string; streams?: string; gh?: (args: string[]) => string };
const fake = (a: Answers = {}) => {
    const calls: string[][] = [];
    const run = (command: string, args: string[]) => {
        calls.push([command, ...args]);
        if (command === 'linear') return (a.linear ?? (() => fixture('linear-issue.json')))();
        if (command === 'bellows' && args[1] === 'streams') return a.streams ?? fixture('streams.json');
        if (command === 'bellows' && args[1] === 'read') return a.transcript ?? fixture('read-envelope.txt');
        if (command === 'gh') {
            if (a.gh) return a.gh(args);
            if (args[1] === 'diff') return 'diff --git a/x b/x\n+line\n';
            if (args[0] === 'api') return '[]';
            if (args.includes('title,body,files,reviews,comments'))
                return JSON.stringify({ title: 'T', body: 'B', files: [], reviews: [], comments: [] });
            return fixture('../enrich/view-open.json');
        }
        throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
    };
    return { run, calls };
};
const parse = (b: any, name: string) =>
    JSON.parse(typeof b.files[name] === 'string' ? b.files[name] : JSON.stringify(b.files[name]));

describe('the transcript read', () => {
    it('never reads the checkpoint stream, never an unfiltered read, and skips the subagent session', () => {
        const { run, calls } = fake();
        bundle.assemble(investigate(), { run });
        const reads = calls.filter((c) => c[0] === 'bellows' && c[2] === 'read');
        expect(reads.length).toBe(3);
        for (const c of reads) {
            expect(c).toContain('--stream');
            expect(c[c.indexOf('--stream') + 1]).toBe('transcript');
            expect(c[c.indexOf('--session') + 1]).toBe(MAIN);
            expect(c.join(' ')).not.toContain('checkpoint');
        }
    });

    it('picks the uuid session even when the subagent is listed last', () => {
        const listing = [
            { stream: 'transcript', session: MAIN },
            { stream: 'transcript', session: 'agent-zzz' },
        ];
        expect(bundle.mainSession(listing)).toBe(MAIN);
        expect(bundle.mainSession([{ stream: 'checkpoint', session: null }])).toBeNull();
    });
});

describe('edits made through the shell', () => {
    const d = digest(fixture('shell-edits.jsonl'), { runId: 'r' });
    const shape = (i: number) => ({
        kind: d.steps[i].kind,
        via: d.steps[i].via,
        paths: d.steps[i].files.map((f: any) => f.path),
        inferred: d.steps[i].inferred,
    });

    it('classifies each shell write as an edit with repo-relative paths, and read-only commands stay commands', () => {
        expect(d.steps.map((s: any) => s.kind)).toEqual([
            'command', // sed -n / grep
            'edit', // cat > test file: the vitest import in the heredoc body is not a test run
            'test_run',
            'edit', // cat > source
            'test_run', // the same command then runs the test
            'edit', // python p='…' open(p,'w')
            'edit', // sed -i
            'edit', // python literal open('Picker.tsx','w') after cd
            'edit', // unreadable path
            'command', // cat file
            'edit', // tee + git apply
        ]);
        expect(shape(1)).toEqual({
            kind: 'edit',
            via: 'shell',
            paths: ['web/test/picker.dom.test.tsx'],
            inferred: undefined,
        });
        expect(d.steps[1].files[0].role).toBe('test');
        expect(shape(3).paths).toEqual(['web/src/components/Picker.tsx']);
        expect(shape(5).paths).toEqual(['web/src/panels/Composer.tsx']);
        expect(shape(6).paths).toEqual(['web/src/components/Picker.tsx']);
        expect(shape(7).paths).toEqual(['web/src/components/Picker.tsx']);
        expect(shape(8)).toMatchObject({ paths: [], inferred: true, via: 'shell' });
        expect(shape(10).paths).toEqual(['docs/notes.md', 'web/src/z.ts']);
    });

    it('derives the test-first summary from shell edits alone', () => {
        expect(d.summary).toMatchObject({
            firstTestEditIndex: 1,
            firstSourceEditIndex: 3,
            testRunsBeforeFirstSourceEdit: 1,
            failingTestRunBeforeFirstSourceEdit: true,
            shellEdits: 7,
        });
        expect(d.steps[2]).toMatchObject({ failed: true, exitCode: 1 });
        expect(d.steps[4]).toMatchObject({ failed: false });
    });

    it('marks tool edits via tool and counts no shell edits for them', () => {
        const tool = digest(TRANSCRIPT);
        expect(tool.steps.filter((s: any) => s.kind === 'edit').every((s: any) => s.via === 'tool')).toBe(true);
        expect(tool.summary.shellEdits).toBe(0);
    });
});

describe('the transcript envelope', () => {
    it('concatenates the segments of every page, split mid-line, and keeps the slice position', () => {
        const read = bundle.transcriptOf(fixture('read-envelope.txt'));
        expect(read).toMatchObject({ offset: 1035418, gapBefore: 1035418, incomplete: false });
        for (const line of read.text.split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
    });

    it('yields a measured digest with steps, skipping queue-operation, system and subagent entries', () => {
        const b = bundle.assemble(investigate(), { run: fake().run });
        const d = parse(b, 'transcript.run-a1.digest.json');
        expect(d).toMatchObject({ state: 'measured', offset: 1035418, gapBefore: 1035418, incomplete: false });
        expect(d.steps.length).toBe(7);
        expect(JSON.stringify(d.steps)).not.toContain('other.ts');
        expect(b.files['transcript.run-a1.jsonl']).toBe(TRANSCRIPT);
    });

    it('is unmeasured, never a crash, for an answer that is not an envelope', () => {
        const b = bundle.assemble(investigate(), { run: fake({ transcript: 'not json' }).run });
        expect(parse(b, 'transcript.run-a1.digest.json').state).toBe('unmeasured');
    });
});

describe('the digest', () => {
    const d = digest(TRANSCRIPT, { runId: 'r' });

    it('lists the actions in order with kind, time and classified paths', () => {
        expect(d.state).toBe('measured');
        expect(d.steps.map((s: any) => s.kind)).toEqual([
            'edit',
            'test_run',
            'edit',
            'test_run',
            'command',
            'gate_run',
            'question',
        ]);
        expect(d.steps.map((s: any) => s.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
        expect(d.steps[0]).toMatchObject({
            at: '2030-01-01T10:04:00Z',
            files: [{ path: '/work/test/helper.test.ts', role: 'test' }],
        });
        expect(d.steps[2].files[0]).toEqual({ path: '/work/src/helper.ts', role: 'source' });
        expect(d.steps[1]).toMatchObject({ failed: true, exitCode: 1, command: 'npx vitest run test/helper.test.ts' });
        expect(d.steps[3]).toMatchObject({ failed: false, exitCode: null });
    });

    it('summarises test-first', () => {
        expect(d.summary).toEqual({
            firstTestEditIndex: 0,
            firstSourceEditIndex: 2,
            testRunsBeforeFirstSourceEdit: 1,
            failingTestRunBeforeFirstSourceEdit: true,
            shellEdits: 0,
            testRunsAfterLastEdit: 2,
        });
    });

    it('truncates a command to 200 characters', () => {
        const long = JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'a'.repeat(500) } }] },
        });
        expect(digest(`${long}\n`).steps[0].command.length).toBe(200);
    });

    it('is unmeasured for a transcript that is not Claude Code JSONL', () => {
        expect(digest(fixture('transcript-other.jsonl'))).toMatchObject({
            state: 'unmeasured',
            reason: 'unsupported transcript format',
        });
    });
});

describe('the spec', () => {
    it('is the linked Linear issue when the first command names a key', () => {
        const { run, calls } = fake();
        const b = bundle.assemble(investigate(), { run });
        expect(parse(b, 'spec.json')).toEqual({
            state: 'measured',
            source: 'linear',
            key: 'ABC-123',
            title: 'Helper rejects empty input',
            description: expect.stringContaining('empty string'),
        });
        expect(calls).toContainEqual(['linear', 'issue', 'view', 'ABC-123', '--json']);
    });

    it('is the task text when it names no issue', () => {
        const { run, calls } = fake();
        const b = bundle.assemble(investigate('Add the feature.'), { run });
        expect(parse(b, 'spec.json')).toEqual({ state: 'measured', source: 'task', text: 'Add the feature.' });
        expect(calls.some((c) => c[0] === 'linear')).toBe(false);
    });

    it('is unmeasured for a GitHub reference', () => {
        expect(bundle.readSpec('fix #12', () => '')).toMatchObject({ state: 'unmeasured' });
    });

    it('is unmeasured when the fetch fails, and the bundle is still written', () => {
        const { run } = fake({
            linear: () => {
                throw new Error('linear could not run: ENOENT');
            },
        });
        const b = bundle.assemble(investigate(), { run });
        expect(parse(b, 'spec.json')).toMatchObject({ state: 'unmeasured', reason: expect.stringContaining('ENOENT') });
        expect(b.files['evidence.json']).toBeDefined();
        expect(b.manifest.files.find((f: any) => f.file === 'spec.json')).toMatchObject({ state: 'unmeasured' });
    });
});

describe('the bundle', () => {
    it('keeps the raw transcript to the cap and says so in the digest and manifest', () => {
        const { run } = fake();
        const b = bundle.assemble(investigate(), { run, maxTranscriptBytes: 400 });
        const raw = b.files['transcript.run-a1.jsonl'] as string;
        expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(400);
        expect(raw.endsWith('\n')).toBe(true);
        const d = parse(b, 'transcript.run-a1.digest.json');
        expect(d).toMatchObject({ rawTruncated: true, rawBytes: Buffer.byteLength(TRANSCRIPT) });
        expect(d.steps.length).toBe(7);
        expect(b.manifest.files.find((f: any) => f.file === 'transcript.run-a1.jsonl').note).toContain('truncated');
    });

    it('writes an unmeasured digest for a foreign transcript and for an unreadable stream list', () => {
        const foreign = bundle.assemble(investigate(), {
            run: fake({ transcript: envelope(fixture('transcript-other.jsonl')) }).run,
        });
        expect(parse(foreign, 'transcript.run-a1.digest.json')).toMatchObject({
            state: 'unmeasured',
            reason: 'unsupported transcript format',
        });
        const none = bundle.assemble(investigate(), { run: fake({ streams: '{"data":{"streams":[]}}' }).run });
        expect(parse(none, 'transcript.run-a1.digest.json').state).toBe('unmeasured');
        expect(none.files['transcript.run-a1.jsonl']).toBeUndefined();
    });

    it('copies the pull request and notes its absence in the manifest', () => {
        const withPr = bundle.assemble(investigate(), { run: fake().run });
        expect(parse(withPr, 'pr.json').title).toBe('T');
        expect(withPr.files['pr.diff']).toContain('+line');
        const without = bundle.assemble(withoutPr(investigate()), { run: fake().run });
        expect(without.files['pr.json']).toBeUndefined();
        expect(without.files['pr.diff']).toBeUndefined();
        expect(without.manifest.files.find((f: any) => f.file === 'pr.json')).toMatchObject({
            state: 'absent',
            reason: 'the task has no pull request',
        });
    });

    it('caps the diff at 4000 lines', () => {
        const big = `${'+x\n'.repeat(5000)}`;
        const b = bundle.assemble(investigate(), {
            run: fake({
                gh: (a) =>
                    a[1] === 'diff'
                        ? big
                        : a[0] === 'api'
                          ? '[]'
                          : a.includes('title,body,files,reviews,comments')
                            ? '{"title":"T"}'
                            : fixture('../enrich/view-open.json'),
            }).run,
        });
        expect((b.files['pr.diff'] as string).trimEnd().split('\n').length).toBe(4000);
    });

    it('lists every file in the manifest with its source and state', () => {
        const b = bundle.assemble(investigate(), { run: fake().run });
        const names = b.manifest.files.map((f: any) => f.file);
        expect(names).toEqual(
            expect.arrayContaining([
                'investigate.json',
                'evidence.json',
                'dimensions.json',
                'candidates.json',
                'spec.json',
                'transcript.run-a1.jsonl',
                'transcript.run-a1.digest.json',
                'pr.json',
                'pr.diff',
            ])
        );
        for (const f of b.manifest.files) {
            expect(f.source).toBeTruthy();
            expect(['measured', 'unmeasured', 'absent']).toContain(f.state);
        }
        expect(Object.keys(b.files).sort()).toEqual(
            expect.arrayContaining(names.filter((n: string) => b.files[n] !== undefined))
        );
    });

    it('main writes the directory and exits 0; usage errors exit 2', () => {
        const out = mkdtempSync(join(tmpdir(), 'judge-'));
        const inFile = join(out, 'in.json');
        writeFileSync(inFile, JSON.stringify(investigate()));
        expect(bundle.main([inFile, join(out, 'b')], { run: fake().run }).code).toBe(0);
        expect(JSON.parse(readFileSync(join(out, 'b', 'manifest.json'), 'utf8')).files.length).toBeGreaterThan(5);
        expect(bundle.main([inFile], { run: fake().run }).code).toBe(2);
    });
});

describe('the judge answers', () => {
    const ajv = new Ajv2020({ strict: true });
    const validate = ajv.compile(JSON.parse(readFileSync(join(JUDGE, 'dims.schema.v1.json'), 'utf8')));
    const evidence = () =>
        JSON.parse(readFileSync(join(FIXTURES, 'dimensions', 'healthy-clarification.evidence.json'), 'utf8'));
    const dims = (over: any = {}) => ({
        outcome: { acceptanceMet: 'met' },
        discipline: { verificationQuality: 1, scopeAdherence: 1, testFirst: 'yes' },
        inputReadiness: { specClarity: 2, complexityStratum: '15-60m', rationale: 'The issue states the scenario.' },
        ...over,
    });

    it('accepts a sound document and rejects a band of 0, a stratum outside the human-time buckets or a long rationale', () => {
        expect(validate(dims()), JSON.stringify(validate.errors)).toBe(true);
        expect(validate(dims({ discipline: { ...dims().discipline, scopeAdherence: 0 } }))).toBe(false);
        expect(validate(dims({ inputReadiness: { ...dims().inputReadiness, complexityStratum: 'medium' } }))).toBe(
            false
        );
        expect(validate(dims({ inputReadiness: { ...dims().inputReadiness, rationale: 'w '.repeat(41) } }))).toBe(
            false
        );
        expect(validate(dims({ discipline: { ...dims().discipline, override: { value: 2, rationale: '' } } }))).toBe(
            false
        );
    });

    it('every enum value appears in the protocol answer it is taken from', () => {
        const spec = JSON.parse(
            readFileSync(
                join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'dimensions', 'spec.v3.json'),
                'utf8'
            )
        );
        const answer = (p: string) => spec.protocols[p].answer as string;
        const props = (validate as any).schema.properties;
        const check = (values: string[], protocol: string) => {
            for (const v of values) expect(answer(protocol), `${protocol}: ${v}`).toContain(v);
        };
        check(
            props.outcome.properties.acceptanceMet.enum.filter((v: string) => v !== 'unmeasured'),
            'acceptance-criteria'
        );
        check(
            props.discipline.properties.testFirst.enum.filter((v: string) => v !== 'unmeasured'),
            'test-first'
        );
        check(
            props.inputReadiness.properties.complexityStratum.enum.filter((v: string) => v !== 'unmeasured'),
            'complexity-stratum'
        );
        expect(answer('verification-quality')).toContain('band 1-4');
        expect(answer('scope-adherence')).toContain('band 1-4');
        expect(answer('spec-clarity')).toContain('band 1-4');
    });

    it('a document valid against the schema scores to a measured goal met and discipline band', () => {
        expect(validate(dims())).toBe(true);
        const out = score(evidence(), dims());
        expect(out.goalMet.state).toBe('measured');
        expect(out.dimensions.discipline.band.state).toBe('measured');
        expect(checkDims(dims(), { state: 'measured' }, evidence())).toEqual([]);
    });

    it('checkDims reports an acceptanceMet that score() rejects', () => {
        const bad = dims({ outcome: { acceptanceMet: 'mostly' } });
        expect(checkDims(bad, { state: 'measured' }, evidence()).join()).toContain('acceptanceMet');
    });

    it('checkDims reports an answer score() rejects and an invalid override', () => {
        const bad = dims({ discipline: { verificationQuality: 9, scopeAdherence: 1, testFirst: 'yes' } });
        expect(checkDims(bad, { state: 'measured' }, evidence()).join()).toContain('verificationQuality');
        const override = dims({ discipline: { ...dims().discipline, override: { value: 7, rationale: 'x' } } });
        expect(checkDims(override, { state: 'measured' }, evidence()).join()).toContain('override');
    });

    it('an unmeasured answer needs a reason, and an unmeasured spec forces acceptance and spec clarity to unmeasured', () => {
        const spec = { state: 'unmeasured', reason: 'x' };
        expect(checkDims(dims(), spec).length).toBe(2);
        const sound = dims({
            outcome: { acceptanceMet: 'unmeasured' },
            inputReadiness: { ...dims().inputReadiness, specClarity: 'unmeasured' },
            reasons: { acceptanceMet: 'no spec', specClarity: 'no spec' },
        });
        expect(validate(sound), JSON.stringify(validate.errors)).toBe(true);
        expect(checkDims(sound, spec)).toEqual([]);
        expect(checkDims({ ...sound, reasons: {} }, spec).length).toBe(2);
        expect(checkDims(dims(), { state: 'measured' })).toEqual([]);
    });
});
