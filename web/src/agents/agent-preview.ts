import {
    AGENT_PARAM_DEFAULT_LENGTH,
    type AgentParam,
    renderAgentParamMap,
    renderAgentPrompt,
} from '@factory-ai/core/contract';

/**
 * The form's preview: the prompt an agent would start with, rendered by the board's own `renderAgentPrompt` (core)
 * on generated sample values, so the substitution and the fenced untrusted section are the real ones. Nothing here
 * is sent anywhere.
 */
export const PREVIEW_NOTE =
    "Sample values stand in for the caller's input. The prompt is rendered the way the board renders it when an agent starts.";

/** The generated sample for one declared parameter. */
export function sampleValue(param: AgentParam): string {
    switch (param.type) {
        case 'integer':
            return '1';
        case 'boolean':
            return 'true';
        case 'enum':
            return param.values?.[0] ?? '';
        case 'string':
            return `example-${param.name}`.slice(0, param.maxLength ?? AGENT_PARAM_DEFAULT_LENGTH);
    }
}

export interface Preview {
    /** The rendered prompt; empty when `error` is set. */
    prompt: string;
    /** Why the samples could not be rendered (core's message), or null. */
    error: string | null;
    samples: { name: string; value: string; untrusted: boolean }[];
    /** The names of the parameters flagged `untrusted`: their values sit in the fenced section of `prompt`. */
    untrusted: string[];
    /** Placeholders that name no declared parameter, as written; they stay in the text. */
    undeclared: string[];
    /** The workflow parameters with their resolved values; null without a workflow. */
    workflow: { name: string; value: string }[] | null;
}

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const PARAM_REF = /^param\.([a-z0-9][a-z0-9-]{0,63})$/;

/** The placeholders of `text` that name no declared parameter, read before any substitution. */
const undeclaredIn = (text: string, names: ReadonlySet<string>): string[] =>
    [...text.matchAll(PLACEHOLDER)]
        .filter((match) => !names.has(PARAM_REF.exec((match[1] ?? '').trim())?.[1] ?? ''))
        .map((match) => match[0]);

/** A sample cannot satisfy an arbitrary pattern, so the preview renders without it. */
const withoutPattern = ({ pattern: _pattern, ...rest }: AgentParam): AgentParam => rest;

export function previewOf(input: {
    promptTemplate: string;
    params: readonly AgentParam[];
    /** The chosen workflow's declared parameter names, null without a workflow. */
    workflowParamNames: readonly string[] | null;
    paramMap: Readonly<Record<string, string>>;
}): Preview {
    const named = input.params.filter((param) => param.name !== '');
    const names = new Set(named.map((param) => param.name));
    const samples = named.map((param) => ({
        name: param.name,
        value: sampleValue(param),
        untrusted: param.untrusted,
    }));
    const sampleInput = Object.fromEntries(samples.map((sample) => [sample.name, sample.value]));
    const rendered = renderAgentPrompt(
        { promptTemplate: input.promptTemplate, params: named.map(withoutPattern) },
        sampleInput
    );
    const undeclared = new Set(undeclaredIn(input.promptTemplate, names));
    let workflow: Preview['workflow'] = null;
    if (input.workflowParamNames !== null) {
        const mapped = rendered.ok ? renderAgentParamMap(input.paramMap, named, rendered.values) : {};
        workflow = input.workflowParamNames.map((name) => ({ name, value: mapped[name] ?? '' }));
        for (const value of Object.values(input.paramMap)) {
            for (const whole of undeclaredIn(value, names)) undeclared.add(whole);
        }
    }
    return {
        prompt: rendered.ok ? rendered.prompt : '',
        error: rendered.ok ? null : rendered.message,
        samples,
        untrusted: samples.filter((sample) => sample.untrusted).map((sample) => sample.name),
        undeclared: [...undeclared],
        workflow,
    };
}
