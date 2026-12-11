import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * The evaluate-task cause lane: deterministic candidates from an evidence document, a label schema
 * and taxonomy for the semantic judge, agreement between two label sets, and cause counts.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SKILL = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task');
const DIR = join(SKILL, 'causes');
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'causes');

const load = async (file: string) => import(pathToFileURL(join(DIR, file)).href);
const { candidates } = await load('candidates.mjs');
const { agreement } = await load('agreement.mjs');
const { aggregate } = await load('aggregate.mjs');
const { CAUSES, primaryCause, checkLabelSet, resolvePointer } = await load('lib.mjs');

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const NAMES = readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.labels.json'))
    .map((f) => f.replace('.labels.json', ''))
    .sort();
const evidenceDoc = (name: string) => json(join(FIXTURES, `${name}.json`));
const labelSet = (name: string) => json(join(FIXTURES, `${name}.labels.json`));
const hintsOf = (name: string, ref: string) =>
    candidates(evidenceDoc(name)).candidates.find((c: { ref: string }) => c.ref === ref)?.hints;

describe('taxonomy and schemas', () => {
    const taxonomy = json(join(DIR, 'taxonomy.v1.json'));

    it('defines every code with a definition and a decision rule, and the kind and confidence scales', () => {
        expect(taxonomy.version).toBe(1);
        expect(taxonomy.causes.map((c: { code: string }) => c.code)).toEqual([...CAUSES]);
        for (const c of taxonomy.causes) {
            expect(c.definition.length).toBeGreaterThan(10);
            expect(c.rule.length).toBeGreaterThan(10);
        }
        expect(taxonomy.kind.values.map((k: { value: string }) => k.value)).toEqual([
            'clarification',
            'correction',
            'none',
        ]);
        expect(taxonomy.confidence.scale.length).toBeGreaterThanOrEqual(3);
    });

    it('every hand-labelled fixture validates against the label schema and cites resolvable evidence', () => {
        const ajv = new Ajv2020({ strict: true });
        const validate = ajv.compile(json(join(DIR, 'label.schema.v1.json')));
        for (const name of NAMES) {
            const set = labelSet(name);
            expect(validate(set), `${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
            expect(checkLabelSet(set, evidenceDoc(name))).toEqual([]);
        }
    });

    it('the labelled fixtures hold at least 12 interventions covering every cause, both kinds, a multi-cause case', () => {
        const labels = NAMES.flatMap((n) => labelSet(n).labels);
        expect(labels.length).toBeGreaterThanOrEqual(12);
        const codes = new Set(labels.flatMap((l: { causes: { code: string }[] }) => l.causes.map((c) => c.code)));
        expect([...CAUSES].filter((c) => !codes.has(c))).toEqual([]);
        expect(new Set(labels.map((l: { kind: string }) => l.kind))).toEqual(
            new Set(['clarification', 'correction', 'none'])
        );
        expect(labels.some((l: { causes: unknown[] }) => l.causes.length > 1)).toBe(true);
    });

    it('every labelled intervention is a candidate of its evidence document', () => {
        for (const name of NAMES) {
            const refs = candidates(evidenceDoc(name)).candidates.map((c: { ref: string }) => c.ref);
            for (const l of labelSet(name).labels) expect(refs).toContain(l.intervention);
        }
    });

    it('checkLabelSet rejects a bad label set and a pointer that resolves nowhere', () => {
        const doc = evidenceDoc('board-ambiguity-and-environment');
        const set = labelSet('board-ambiguity-and-environment');
        const bad = structuredClone(set);
        bad.labels[0].causes = [
            { code: 'unknown', confidence: 0.5, evidence: ['run:b1'] },
            { code: 'environment', confidence: 0.5, evidence: ['run:nope'] },
            { code: 'environment', confidence: 2, evidence: [] },
        ];
        bad.labels[1].intervention = 'retry@run:missing';
        const problems = checkLabelSet(bad, doc).join('\n');
        expect(problems).toMatch(/unknown.*alone/);
        expect(problems).toMatch(/duplicate cause/);
        expect(problems).toMatch(/confidence/);
        expect(problems).toMatch(/run:nope/);
        expect(problems).toMatch(/not a candidate/);
        expect(problems).toMatch(/no evidence/);
    });

    it('resolvePointer accepts an evidence string of the document and an event:<seq>', () => {
        const doc = evidenceDoc('local-clarify-and-stop');
        expect(resolvePointer(doc, 'line:5')).toBe(true);
        expect(resolvePointer(doc, 'event:2')).toBe(true);
        expect(resolvePointer(doc, 'event:99')).toBe(false);
        expect(resolvePointer(doc, 'line:99')).toBe(false);
    });
});

describe('candidates', () => {
    it('lists follow-ups, retries, reruns, answers, stops, review comments and approvals with stable refs', () => {
        const refs = (n: string) => candidates(evidenceDoc(n)).candidates.map((c: { ref: string }) => c.ref);
        expect(refs('board-spec-and-context')).toEqual(['follow_up@run:a2', 'follow_up@run:a3']);
        expect(refs('board-ambiguity-and-environment')).toEqual([
            'question_answered@run:b1/question:q-1#0',
            'rerun@run:b2',
            'retry@run:b3',
        ]);
        expect(refs('board-review-and-agent')).toEqual([
            'review_comment@enrichment:pr/reviewComment#0',
            'review_comment@enrichment:pr/reviewComment#1',
            'follow_up@run:c2',
            'follow_up@run:c3',
            'approval@run:c1#0',
        ]);
        expect(refs('local-clarify-and-stop')).toEqual(['question_answered@line:5', 'follow_up@line:10', 'stop@line:15']);
    });

    it('hints environment for a no-commit retry after a gate failure and a rerun after an infrastructure failure', () => {
        const rule = (h: { rule: string }[]) => h.map((x) => x.rule);
        const rerun = hintsOf('board-ambiguity-and-environment', 'rerun@run:b2');
        expect(rerun).toEqual([{ field: 'cause', value: 'environment', rule: 'after_infrastructure_failure' }]);
        const retry = hintsOf('board-ambiguity-and-environment', 'retry@run:b3');
        expect(retry).toEqual([{ field: 'cause', value: 'environment', rule: 'gate_only_retry' }]);
        expect(rule(retry)).toEqual(['gate_only_retry']);
    });

    it('a retry that committed after a gate failure gets no environment hint', () => {
        const doc = structuredClone(evidenceDoc('board-ambiguity-and-environment'));
        doc.runs[2].newCommit = { state: 'measured', value: true };
        const c = candidates(doc).candidates.find((x: { ref: string }) => x.ref === 'retry@run:b3');
        expect(c.hints).toEqual([]);
        doc.runs[2].newCommit = { state: 'unmeasured', reason: 'x' };
        expect(candidates(doc).candidates.find((x: { ref: string }) => x.ref === 'retry@run:b3').hints).toEqual([]);
    });

    it('hints clarification for a question answered before the first commit, from commit events or run commits', () => {
        const q = 'question_answered@run:b1/question:q-1#0';
        expect(hintsOf('board-ambiguity-and-environment', q)).toEqual([
            { field: 'kind', value: 'clarification', rule: 'answered_before_first_commit' },
        ]);
        expect(hintsOf('local-clarify-and-stop', 'question_answered@line:5')).toEqual([
            { field: 'kind', value: 'clarification', rule: 'answered_before_first_commit' },
        ]);
        const late = structuredClone(evidenceDoc('local-clarify-and-stop'));
        late.events[3].at = '2030-04-01T09:10:00.000Z';
        expect(
            candidates(late).candidates.find((c: { ref: string }) => c.ref === 'question_answered@line:5').hints
        ).toEqual([]);
        const committed = structuredClone(evidenceDoc('board-ambiguity-and-environment'));
        committed.runs[0].newCommit = { state: 'measured', value: true };
        expect(
            candidates(committed).candidates.find((c: { ref: string }) => c.ref === q).hints
        ).toEqual([]);
    });

    it('hints required_approval for a workflow approval and nothing for a plain follow-up', () => {
        expect(hintsOf('board-review-and-agent', 'approval@run:c1#0')).toEqual([
            { field: 'cause', value: 'required_approval', rule: 'workflow_approval' },
        ]);
        expect(hintsOf('board-spec-and-context', 'follow_up@run:a2')).toEqual([]);
        expect(hintsOf('local-clarify-and-stop', 'stop@line:15')).toEqual([]);
    });

    it('an unmeasured approvals fact lists no approval, and the output is deterministic', () => {
        const doc = evidenceDoc('local-clarify-and-stop');
        expect(candidates(doc).candidates.some((c: { type: string }) => c.type === 'approval')).toBe(false);
        expect(JSON.stringify(candidates(doc))).toBe(JSON.stringify(candidates(structuredClone(doc))));
        expect(candidates(doc).source).toEqual(doc.source);
        expect(candidates(doc).schemaVersion).toBe(1);
    });

});

/** Label sets over refs r0..r(n-1) whose primary causes are `codes`. */
const setOf = (codes: string[], id = 'judge') => ({
    schemaVersion: 1,
    taxonomyVersion: 1,
    source: { kind: 'board', id: 't' },
    judge: { kind: 'model', id },
    labels: codes.map((code, i) => ({
        intervention: `r${i}`,
        causes: [{ code, confidence: 1, evidence: ['run:x'] }],
        kind: 'correction',
    })),
});
const repeat = (codes: string[], n: number) => Array.from({ length: n }, () => codes);

describe('agreement', () => {
    it('Cohen kappa matches the textbook 2x2 case: 20 yy, 5 yn, 10 ny, 15 nn is 0.4', () => {
        const pairs = [...repeat(['agent_reasoning', 'agent_reasoning'], 20), ...repeat(['agent_reasoning', 'environment'], 5), ...repeat(['environment', 'agent_reasoning'], 10), ...repeat(['environment', 'environment'], 15)];
        const r = agreement(setOf(pairs.map((p) => p[0] as string)), setOf(pairs.map((p) => p[1] as string)));
        expect(r.interventions).toBe(50);
        expect(r.primaryKappa.value).toBeCloseTo(0.4, 10);
        expect(r.exactSet).toEqual({ state: 'measured', value: 0.7 });
    });

    it('kappa is 1 for identical sets and 0 for chance-level agreement, and unmeasured when chance is total', () => {
        const same = agreement(setOf(['environment', 'spec_changed', 'unknown']), setOf(['environment', 'spec_changed', 'unknown']));
        expect(same.primaryKappa.value).toBe(1);
        const chance = agreement(setOf(['environment', 'environment', 'spec_changed', 'spec_changed']), setOf(['environment', 'spec_changed', 'environment', 'spec_changed']));
        expect(chance.primaryKappa.value).toBe(0);
        const one = agreement(setOf(['environment', 'environment']), setOf(['environment', 'environment']));
        expect(one.primaryKappa.state).toBe('unmeasured');
        expect(agreement(setOf([]), setOf([])).primaryKappa.state).toBe('unmeasured');
    });

    it('reports per-cause, exact-set and kind agreement on multi-cause labels, matched by ref', () => {
        const a = setOf(['agent_reasoning', 'environment', 'spec_changed']);
        const b = setOf(['agent_reasoning', 'environment', 'unknown']);
        a.labels[0].causes.push({ code: 'missing_guardrail', confidence: 0.5, evidence: ['run:x'] });
        a.labels[1].kind = 'clarification';
        b.labels.reverse();
        const r = agreement(a, b);
        expect(r.interventions).toBe(3);
        expect(r.exactSet.value).toBeCloseTo(1 / 3, 10);
        expect(r.perCause.missing_guardrail).toEqual({ both: 0, onlyA: 1, onlyB: 0, neither: 2, agreement: 2 / 3 });
        expect(r.perCause.environment.agreement).toBe(1);
        expect(r.kind).toEqual({ compared: 3, agreed: 2, agreement: 2 / 3 });
        expect(r.unknown).toEqual({ a: 0, b: 1, both: 0, interventions: 3 });
        expect(Object.keys(r.perCause)).toEqual([...CAUSES]);
    });

    it('lists interventions only one side labelled and never counts them', () => {
        const r = agreement(setOf(['environment', 'spec_changed']), setOf(['environment']));
        expect(r.interventions).toBe(1);
        expect(r.onlyA).toEqual(['r1']);
        expect(r.onlyB).toEqual([]);
    });

    it('a judge label set compared with the hand labels of a fixture is reproducible', () => {
        const hand = labelSet('board-review-and-agent');
        const judge = structuredClone(hand);
        judge.judge = { kind: 'model', id: 'sample' };
        judge.labels[1].causes = [{ code: 'agent_reasoning', confidence: 0.4, evidence: ['event:2'] }];
        const r = agreement(hand, judge);
        expect(r.interventions).toBe(5);
        expect(r.exactSet.value).toBe(0.8);
        expect(r.primaryKappa.value).toBeCloseTo((0.8 - 0.2) / (1 - 0.2), 10);
    });

});

describe('aggregate', () => {
    it('counts each intervention once per cause, weighted and unweighted, and reports unknown', () => {
        const r = aggregate(NAMES.map(labelSet));
        expect(r.interventions).toBe(13);
        expect(r.causes.environment).toEqual({ count: 2, weighted: 1.7 });
        expect(r.causes.agent_reasoning).toEqual({ count: 1, weighted: 0.7 });
        expect(r.causes.missing_guardrail).toEqual({ count: 1, weighted: 0.6 });
        expect(r.causes.missing_context).toEqual({ count: 2, weighted: 1.6 });
        expect(r.causes.unknown).toEqual({ count: 1, weighted: 0.5 });
        expect(Object.keys(r.causes)).toEqual([...CAUSES]);
        expect(r.primary.agent_reasoning).toBe(1);
        expect(r.kind).toEqual({ clarification: 2, correction: 7, none: 4 });
        expect(r.unknownShare).toEqual({ state: 'measured', value: 1 / 13 });
        expect(r.sources).toEqual(['sess-d', 'task-a', 'task-b', 'task-c']);
    });

    it('an empty set has an unmeasured unknown share, never 0', () => {
        expect(aggregate([]).unknownShare.state).toBe('unmeasured');
    });

    it('rejects a duplicated cause within one label', () => {
        const bad = structuredClone(labelSet('board-spec-and-context'));
        bad.labels[0].causes.push(bad.labels[0].causes[0]);
        expect(() => aggregate([bad])).toThrow(/duplicate cause/);
    });

    it('primaryCause is the first listed cause', () => {
        expect(primaryCause(labelSet('board-review-and-agent').labels[3])).toBe('agent_reasoning');
    });

});
        expect(r.status, r.stderr).toBe(0);
        expect(JSON.parse(r.stdout)).toEqual(aggregate(NAMES.map(labelSet)));
        expect(spawnSync('node', [join(DIR, 'aggregate.mjs')]).status).toBe(2);
    });
});

describe('CLIs', () => {
    const cli = (script: string, ...args: string[]) =>
        spawnSync('node', [join(DIR, script), ...args], { encoding: 'utf8' });

    it('candidates, agreement and aggregate print their documents; each exits 2 on bad input', () => {
        const files = NAMES.map((n) => join(FIXTURES, `${n}.labels.json`));
        const doc = cli('candidates.mjs', join(FIXTURES, 'board-spec-and-context.json'));
        expect(doc.status, doc.stderr).toBe(0);
        expect(JSON.parse(doc.stdout)).toEqual(candidates(evidenceDoc('board-spec-and-context')));
        const same = cli('agreement.mjs', files[0] as string, files[0] as string);
        expect(same.status, same.stderr).toBe(0);
        expect(JSON.parse(same.stdout).exactSet.value).toBe(1);
        const all = cli('aggregate.mjs', ...files);
        expect(all.status, all.stderr).toBe(0);
        expect(JSON.parse(all.stdout)).toEqual(aggregate(NAMES.map(labelSet)));
        expect(cli('candidates.mjs', '/nonexistent.json').status).toBe(2);
        expect(cli('agreement.mjs', files[0] as string).status).toBe(2);
        expect(cli('aggregate.mjs').status).toBe(2);
    });
});
