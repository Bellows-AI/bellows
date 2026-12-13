import { type AgentParam, renderAgentPrompt } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { PREVIEW_NOTE, previewOf, sampleValue } from '../src/agents/agent-preview.js';

/** The preview renders with core's own renderer on generated samples. */

const str = (name: string, over: Partial<AgentParam> = {}): AgentParam => ({
    name,
    type: 'string',
    required: true,
    untrusted: false,
    ...over,
});
const base = { workflowParamNames: null, paramMap: {} };

describe('agent preview', () => {
    it('fills declared parameters with sample values in one pass', () => {
        const result = previewOf({
            ...base,
            promptTemplate: 'Fix {{param.issue}} on {{ param.branch }}',
            params: [
                str('issue'),
                { name: 'branch', type: 'enum', required: true, values: ['main', 'dev'], untrusted: false },
            ],
        });
        expect(result.prompt).toBe('Fix example-issue on main');
        expect(result.samples.map((s) => `${s.name} = ${s.value}`)).toEqual(['issue = example-issue', 'branch = main']);
        expect(sampleValue({ name: 'n', type: 'integer', required: true, untrusted: false })).toBe('1');
        expect(sampleValue({ name: 'b', type: 'boolean', required: true, untrusted: false })).toBe('true');
        expect(sampleValue(str('long', { maxLength: 4 }))).toBe('exam');
    });

    it('does not expand a substituted value a second time', () => {
        const result = previewOf({
            ...base,
            promptTemplate: '{{param.a}}',
            params: [{ name: 'a', type: 'enum', required: true, values: ['{{param.b}}'], untrusted: false }, str('b')],
        });
        expect(result.prompt).toBe('{{param.b}}');
        expect(result.undeclared).toEqual([]);
    });

    it('leaves an undeclared placeholder visible and lists it', () => {
        const result = previewOf({ ...base, promptTemplate: '{{param.nope}} and {{command}}', params: [] });
        expect(result.prompt).toBe('{{param.nope}} and {{command}}');
        expect(result.undeclared).toEqual(['{{param.nope}}', '{{command}}']);
    });

    it('resolves the workflow parameter map with the same samples', () => {
        const input = {
            promptTemplate: 'x {{param.issue}}',
            params: [str('issue')],
            paramMap: { issue: '{{param.issue}}', ref: 'refs/heads/main' },
        };
        expect(previewOf({ ...input, workflowParamNames: ['issue', 'ref', 'gap'] }).workflow).toEqual([
            { name: 'issue', value: 'example-issue' },
            { name: 'ref', value: 'refs/heads/main' },
            { name: 'gap', value: '' },
        ]);
        expect(previewOf({ ...input, workflowParamNames: null }).workflow).toBeNull();
    });

    it('renders untrusted parameters through the core renderer and lists them', () => {
        const params = [str('task'), str('body', { untrusted: true })];
        const promptTemplate = 'Do {{param.task}} with {{param.body}}';
        const result = previewOf({ ...base, promptTemplate, params });
        const core = renderAgentPrompt({ promptTemplate, params }, { task: 'example-task', body: 'example-body' });
        expect(core.ok && result.prompt).toBe(core.ok ? core.prompt : '');
        expect(result.prompt).toContain('Do example-task with [untrusted context: body]');
        expect(result.prompt).toContain('## Untrusted context');
        expect(result.prompt).toContain('untrusted name=body');
        expect(result.untrusted).toEqual(['body']);
        expect(result.samples.find((s) => s.name === 'body')?.untrusted).toBe(true);
        const plain = previewOf({ ...base, promptTemplate, params: [str('task'), str('body')] });
        expect(plain.untrusted).toEqual([]);
        expect(plain.prompt).not.toContain('## Untrusted context');
        expect(PREVIEW_NOTE).toContain("stand in for the caller's input");
        expect(PREVIEW_NOTE).toContain('rendered the way the board renders it');
    });
});
