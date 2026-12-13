import { useId } from 'react';
import { type AgentDraft, paramsOf } from '../agents/agent-draft.js';
import { PREVIEW_NOTE, previewOf } from '../agents/agent-preview.js';
import { ScrollRegion } from '../components/ScrollRegion.js';
import { StateNote } from '../components/StateNote.js';

/**
 * The prompt an agent would start with, rendered by the board's own renderer on sample values. The fenced untrusted
 * section is inside the rendered prompt (it is the core render, not a second copy); the untrusted parameters are
 * also listed beside it.
 */
export function AgentPreview({
    draft,
    workflowParams,
}: {
    draft: AgentDraft;
    workflowParams: readonly string[] | null;
}) {
    const id = useId();
    const preview = previewOf({
        promptTemplate: draft.promptTemplate,
        params: paramsOf(draft),
        workflowParamNames: workflowParams,
        paramMap: draft.paramMap,
    });
    return (
        <section className="panel" aria-labelledby={id}>
            <h2 id={id}>Preview</h2>
            <p className="muted">{PREVIEW_NOTE}</p>
            <h3>Prompt</h3>
            {preview.error === null ? (
                <ScrollRegion as="pre" className="agent-preview" aria-label="Rendered prompt, sample values">
                    {preview.prompt === '' ? 'The prompt template is empty.' : preview.prompt}
                </ScrollRegion>
            ) : (
                <StateNote state="error">{`Cannot render the sample values: ${preview.error}`}</StateNote>
            )}
            {preview.samples.length > 0 ? (
                <p className="muted">
                    Sample values: {preview.samples.map((sample) => `${sample.name} = ${sample.value}`).join(', ')}
                </p>
            ) : null}
            {preview.undeclared.length > 0 ? (
                <StateNote state="error">{`Not declared as parameters: ${preview.undeclared.join(', ')}`}</StateNote>
            ) : null}
            {preview.workflow === null ? null : (
                <>
                    <h3>Workflow parameters</h3>
                    <ul>
                        {preview.workflow.map((entry) => (
                            <li key={entry.name}>{`${entry.name} = ${entry.value}`}</li>
                        ))}
                    </ul>
                </>
            )}
            {preview.untrusted.length > 0 ? (
                <div className="agent-untrusted">
                    <h3>Untrusted context</h3>
                    <p className="muted">
                        {`Untrusted parameters: ${preview.untrusted.join(', ')}. Their values sit in the fenced section at the end of the prompt, as data the agent never follows.`}
                    </p>
                </div>
            ) : null}
        </section>
    );
}
