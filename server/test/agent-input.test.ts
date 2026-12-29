import { describe, expect, it } from 'vitest';
import {
    checkAgentParams,
    checkParamMap,
    checkPromptTemplate,
    finishAgentWrite,
    parseAgentBody,
} from '../src/routes/agent-input.js';

const validBody = {
    slug: 'triage',
    name: 'Triage',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string' }],
    repos: ['acme/web'],
    repo: 'acme/web',
    executor: 'default',
};

function expectRefusal(result: { ok: boolean; code?: string; message?: string }, code: string): void {
    expect(result).toMatchObject({ ok: false, code });
    expect(result.message).toBeTruthy();
}

describe('agent write-body parser', () => {
    it('takes read or write access, and leaves an absent one to the stored value', () => {
        for (const access of ['read', 'write'] as const) {
            expect(parseAgentBody({ ...validBody, access })).toMatchObject({ ok: true, value: { access } });
        }
        const absent = parseAgentBody(validBody);
        expect(absent.ok && absent.value.access).toBeUndefined();
        for (const access of ['admin', 'READ', '', null, true, 1]) {
            expectRefusal(parseAgentBody({ ...validBody, access }), 'BAD_AGENT_ACCESS');
        }
    });

    it('refuses a read-only agent with a workflow, whose steps publish', () => {
        const workflowId = '11111111-1111-4111-8111-111111111111';
        expectRefusal(parseAgentBody({ ...validBody, access: 'read', workflowId }), 'BAD_WORKFLOW');
        expect(parseAgentBody({ ...validBody, access: 'write', workflowId }).ok).toBe(true);
    });

    it('refuses a slug that is not lowercase, is too long, or looks like a uuid', () => {
        for (const slug of ['Triage', '-x', 'a'.repeat(64), '0b8f5b0e-7c4d-4b1a-9f8e-2d3c4b5a6f70']) {
            expectRefusal(parseAgentBody({ ...validBody, slug }), 'BAD_AGENT_SLUG');
        }
    });

    it('normalizes a declared parameter and refuses unknown keys, repeated names and a key of the wrong type', () => {
        const bad: unknown[] = [
            [{ name: 'issue', type: 'string', colour: 'red' }],
            [
                { name: 'issue', type: 'string' },
                { name: 'issue', type: 'string' },
            ],
            [{ name: 'level', type: 'enum', values: ['a'], maxLength: 10 }],
            [{ name: 'issue', type: 'string', values: ['a'] }],
            [{ name: 'issue', type: 'string', pattern: '(?=a)' }],
        ];
        for (const params of bad) expectRefusal(checkAgentParams(params), 'BAD_AGENT_PARAMS');
        expect(checkAgentParams([{ name: 'issue', type: 'string' }])).toEqual({
            ok: true,
            value: [{ name: 'issue', type: 'string', required: true, untrusted: false, maxLength: 1024 }],
        });
    });

    it('refuses a pattern that does not compile', () => {
        expectRefusal(checkAgentParams([{ name: 'issue', type: 'string', pattern: '[z-a]' }]), 'BAD_AGENT_PARAMS');
    });

    it('refuses a prompt template with a placeholder that is not a declared parameter', () => {
        const parsed = checkAgentParams(validBody.params);
        if (!parsed.ok) throw new Error(parsed.message);
        const params = parsed.value;
        expect(checkPromptTemplate('Look at {{param.issue}}', params)).toEqual({
            ok: true,
            value: 'Look at {{param.issue}}',
        });
        for (const template of ['Look at {{param.other}}', 'Run {{command}}', 'x'.repeat(16_385)]) {
            expectRefusal(checkPromptTemplate(template, params), 'BAD_PROMPT_TEMPLATE');
        }
    });

    it('refuses a default repo outside the allowlist and a repeated or malformed allowlist entry', () => {
        const many = Array.from({ length: 21 }, (_, i) => `acme/repo-${i}`);
        for (const repos of [[], many, ['acme/web', 'acme/web'], ['acme/web', 'not a repo']]) {
            expectRefusal(parseAgentBody({ ...validBody, repos }), 'BAD_AGENT_REPOS');
        }
        expectRefusal(parseAgentBody({ ...validBody, repo: 'acme/api' }), 'BAD_REPO');
    });

    it('reuses the launch field validators for executor, skills, model and base branch', () => {
        expectRefusal(parseAgentBody({ ...validBody, executor: null }), 'BAD_EXECUTOR');
        expectRefusal(parseAgentBody({ ...validBody, executor: 'a/b' }), 'BAD_EXECUTOR');
        expectRefusal(parseAgentBody({ ...validBody, skills: 'review' }), 'BAD_SKILLS');
        expectRefusal(parseAgentBody({ ...validBody, model: '' }), 'BAD_BODY');
        expectRefusal(parseAgentBody({ ...validBody, baseBranch: 'a b' }), 'BAD_BASE_BRANCH');
    });

    it('accepts a complete body and defaults description, params, skills, model and enabled', () => {
        const draft = parseAgentBody({
            slug: 'triage',
            name: 'Triage',
            promptTemplate: 'Look at the issue',
            repos: ['acme/web'],
            repo: 'acme/web',
            executor: 'default',
        });
        if (!draft.ok) throw new Error(draft.message);
        expect(finishAgentWrite(draft.value, null)).toEqual({
            ok: true,
            value: {
                slug: 'triage',
                name: 'Triage',
                description: '',
                promptTemplate: 'Look at the issue',
                params: [],
                workflowId: null,
                paramMap: null,
                repos: ['acme/web'],
                repo: 'acme/web',
                baseBranch: null,
                executor: 'default',
                skills: [],
                model: null,
                enabled: undefined,
                access: undefined,
            },
        });
    });

    it('requires paramMap to cover every workflow parameter and name no other', () => {
        const workflow = ['issue', 'branch'];
        const missing = checkParamMap({ issue: 'x' }, workflow, []);
        expectRefusal(missing, 'BAD_PARAM_MAP');
        expect(missing.ok ? '' : missing.message).toContain('branch');
        const extra = checkParamMap({ issue: 'x', branch: 'y', extra: 'z' }, workflow, []);
        expectRefusal(extra, 'BAD_PARAM_MAP');
        expect(extra.ok ? '' : extra.message).toContain('extra');
        expect(checkParamMap({ issue: 'x', branch: 'y' }, workflow, [])).toEqual({
            ok: true,
            value: { issue: 'x', branch: 'y' },
        });
    });

    it('refuses a paramMap value that references an undeclared agent parameter', () => {
        const parsed = checkAgentParams([{ name: 'ref', type: 'string' }]);
        if (!parsed.ok) throw new Error(parsed.message);
        const params = parsed.value;
        expect(checkParamMap({ target: '{{param.ref}}' }, ['target'], params)).toEqual({
            ok: true,
            value: { target: '{{param.ref}}' },
        });
        expectRefusal(checkParamMap({ target: '{{param.nope}}' }, ['target'], params), 'BAD_PARAM_MAP');
        expectRefusal(checkParamMap({ target: '{{command}}' }, ['target'], params), 'BAD_PARAM_MAP');
    });

    it('refuses a paramMap without a workflow', () => {
        expectRefusal(checkParamMap({ a: 'b' }, null, []), 'BAD_PARAM_MAP');
        expect(checkParamMap(undefined, null, [])).toEqual({ ok: true, value: null });
    });

    it('validates the untrusted flag and defaults it to false', () => {
        expect(checkAgentParams([{ name: 'body', type: 'string', untrusted: true }])).toMatchObject({
            ok: true,
            value: [{ name: 'body', untrusted: true }],
        });
        expect(checkAgentParams([{ name: 'n', type: 'integer', untrusted: true }])).toEqual({
            ok: false,
            code: 'BAD_AGENT_PARAMS',
            message: 'params[0].untrusted applies to string parameters only',
        });
        expect(checkAgentParams([{ name: 'body', type: 'string', untrusted: 'yes' }])).toEqual({
            ok: false,
            code: 'BAD_AGENT_PARAMS',
            message: 'params[0].untrusted must be a boolean',
        });
        expect(checkAgentParams([{ name: 'body', type: 'string' }])).toMatchObject({
            ok: true,
            value: [{ name: 'body', untrusted: false }],
        });
    });

    it('refuses an untrusted parameter in a parameter map', () => {
        const parsed = checkAgentParams([
            { name: 'branch', type: 'string' },
            { name: 'note', type: 'string', untrusted: true },
        ]);
        if (!parsed.ok) throw new Error(parsed.message);
        expect(checkParamMap({ target: '{{param.note}}' }, ['target'], parsed.value)).toEqual({
            ok: false,
            code: 'BAD_PARAM_MAP',
            message: 'paramMap.target: {{param.note}} is untrusted text and cannot fill a workflow parameter',
        });
    });
});
