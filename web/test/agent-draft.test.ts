import type { AgentParam, AgentView } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import {
    clientProblems,
    draftOf,
    emptyDraft,
    fieldOfCode,
    newParamDraft,
    slugOf,
    writeOf,
} from '../src/agents/agent-draft.js';

/** Draft ⇄ write conversion, the client's cheap checks and the code → field map. */

const params: AgentParam[] = [
    { name: 'issue', type: 'string', required: true, maxLength: 200, pattern: '^[a-z]+$', untrusted: false },
    { name: 'body', type: 'string', required: false, untrusted: true, description: 'The body' },
    { name: 'level', type: 'enum', required: true, values: ['low', 'high'], untrusted: false },
];
const view: AgentView = {
    id: 'a1',
    slug: 'triage',
    name: 'Triage',
    description: 'Triage issues',
    promptTemplate: 'Look at {{param.issue}}',
    params,
    workflow: { id: 'wf-org', name: 'Triage flow' },
    paramMap: { issue: '{{param.issue}}' },
    repos: ['acme/web', 'acme/api'],
    repo: 'acme/web',
    baseBranch: 'main',
    executor: 'org-exec',
    skills: ['factory-fix'],
    model: 'claude-sonnet-5-5',
    botUserId: null,
    access: 'write',
    enabled: false,
    createdBy: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
} as AgentView;

const string = (name: string, over: object = {}) => ({ ...newParamDraft(), name, ...over });
const complete = () => ({
    ...emptyDraft(),
    name: 'Triage',
    slug: 'triage',
    promptTemplate: 'Look at {{param.issue}}',
    params: [string('issue')],
    repos: ['acme/web'],
    repo: 'acme/web',
    executor: 'org-exec',
});

describe('draft conversion', () => {
    it('round-trips a stored view through the draft and back to the same write', () => {
        expect(writeOf(draftOf(view))).toEqual({
            slug: 'triage',
            name: 'Triage',
            description: 'Triage issues',
            promptTemplate: 'Look at {{param.issue}}',
            params,
            workflowId: 'wf-org',
            paramMap: { issue: '{{param.issue}}' },
            repos: ['acme/web', 'acme/api'],
            repo: 'acme/web',
            baseBranch: 'main',
            executor: 'org-exec',
            skills: ['factory-fix'],
            model: 'claude-sonnet-5-5',
            enabled: false,
            access: 'write',
        });
    });

    it('drops empty optional fields and keeps type-specific ones in the write', () => {
        const write = writeOf({
            ...complete(),
            params: [
                string('count', { type: 'integer', maxLength: '5', pattern: 'x', values: 'a', untrusted: true }),
                string('text', { maxLength: '', pattern: '' }),
                string('kind', { type: 'enum', values: 'a\n\n b ' }),
            ],
        });
        expect(write.description).toBe('');
        expect(write.baseBranch).toBeNull();
        expect(write.model).toBeNull();
        expect(write.workflowId).toBeNull();
        expect(write.paramMap).toBeNull();
        expect(write.params[0]).toEqual({ name: 'count', type: 'integer', required: true, untrusted: false });
        expect(write.params[1]).toEqual({ name: 'text', type: 'string', required: true, untrusted: false });
        expect(write.params[2]?.values).toEqual(['a', 'b']);
    });

    it('derives a slug from a name', () => {
        expect(slugOf('Triage Issues!')).toBe('triage-issues');
        expect(slugOf('Ünï code')).toBe('uni-code');
        expect(slugOf('!!!')).toBe('');
        const long = slugOf(`${'abcdefghi '.repeat(10)}`.slice(0, 100));
        expect(long.length).toBeLessThanOrEqual(63);
        expect(long.endsWith('-')).toBe(false);
    });
});

describe('client problems', () => {
    it('reports each field problem with the field it belongs to', () => {
        const cases: [object, string, string | RegExp][] = [
            [{ name: '' }, 'name', /Name/],
            [{ slug: '-x' }, 'slug', /Slug/],
            [
                { promptTemplate: '{{param.nope}}', params: [] },
                'promptTemplate',
                '{{param.nope}} names a parameter that is not declared.',
            ],
            [
                { promptTemplate: '{{command}}' },
                'promptTemplate',
                '{{command}} is not a placeholder: write {{param.name}}',
            ],
            [{ params: [string('issue'), string('issue')] }, 'params', /declared twice/],
            [{ params: [string('issue', { maxLength: '5000' })] }, 'params', /max length/],
            [{ params: [string('issue', { description: 'x'.repeat(161) })] }, 'params', /description/],
            [{ params: [string('issue', { pattern: 'x'.repeat(257) })] }, 'params', /pattern/],
            [{ params: [string('issue', { type: 'enum', values: '' })] }, 'params', /distinct values/],
            [{ repos: [], repo: 'acme/web' }, 'repos', /at least one/],
            [{ repo: 'acme/other' }, 'repo', /default repository/],
            [{ executor: '' }, 'executor', /executor/],
        ];
        for (const [over, field, text] of cases) {
            const problems = clientProblems({ ...complete(), ...over }, null) as Record<string, string>;
            expect(Object.keys(problems), field).toContain(field);
            if (typeof text === 'string') expect(problems[field]).toBe(text);
            else expect(problems[field]).toMatch(text);
        }
    });

    it('accepts a complete draft and a workflow whose map covers every parameter', () => {
        expect(clientProblems(complete(), null)).toEqual({});
        const withFlow = {
            ...complete(),
            workflowId: 'wf-org',
            paramMap: { issue: '{{param.issue}}', ref: 'main' },
        };
        expect(clientProblems(withFlow, ['issue', 'ref'])).toEqual({});
        const missing = clientProblems({ ...withFlow, paramMap: { issue: '{{param.issue}}' } }, ['issue', 'ref']);
        expect(missing.workflow).toContain('ref');
        const unknown = clientProblems({ ...withFlow, paramMap: { issue: '{{param.nope}}', ref: 'main' } }, [
            'issue',
            'ref',
        ]);
        expect(unknown.workflow).toContain('{{param.nope}}');
        const extra = clientProblems({ ...withFlow, paramMap: { ...withFlow.paramMap, extra: 'x' } }, ['issue', 'ref']);
        expect(extra.workflow).toContain('extra');
    });

    it('refuses an untrusted parameter in the workflow map', () => {
        const draft = {
            ...complete(),
            promptTemplate: '{{param.branch}} {{param.note}}',
            params: [string('branch'), string('note', { untrusted: true })],
            workflowId: 'wf-org',
            paramMap: { target: '{{param.branch}}-{{param.note}}' },
        };
        expect(clientProblems(draft, ['target']).workflow).toBe(
            'Workflow parameter “target”: {{param.note}} is untrusted text and cannot fill a workflow parameter.'
        );
    });
});

describe('refusal fields', () => {
    it('maps every server error code of the agents routes to a field', () => {
        const table: [string | undefined, string][] = [
            ['BAD_AGENT_SLUG', 'slug'],
            ['AGENT_SLUG_TAKEN', 'slug'],
            ['BAD_NAME', 'name'],
            ['BAD_PROMPT_TEMPLATE', 'promptTemplate'],
            ['BAD_AGENT_PARAMS', 'params'],
            ['BAD_AGENT_REPOS', 'repos'],
            ['UNKNOWN_REPO', 'repos'],
            ['BAD_REPO', 'repo'],
            ['BAD_EXECUTOR', 'executor'],
            ['UNKNOWN_EXECUTOR', 'executor'],
            ['EXECUTOR_SUSPENDED', 'executor'],
            ['NO_MODEL', 'executor'],
            ['BAD_SKILLS', 'skills'],
            ['UNKNOWN_SKILL', 'skills'],
            ['BAD_BASE_BRANCH', 'baseBranch'],
            ['UNKNOWN_BASE_BRANCH', 'baseBranch'],
            ['BAD_WORKFLOW', 'workflow'],
            ['UNKNOWN_WORKFLOW', 'workflow'],
            ['BAD_PARAM_MAP', 'workflow'],
            ['AGENT_IN_USE', 'form'],
            ['UNKNOWN_AGENT', 'form'],
            ['AGENTS_UNAVAILABLE', 'form'],
            ['BAD_BODY', 'form'],
            [undefined, 'form'],
            ['SOMETHING_ELSE', 'form'],
        ];
        for (const [code, field] of table) expect(fieldOfCode(code), String(code)).toBe(field);
    });
});
