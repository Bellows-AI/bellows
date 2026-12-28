import { AGENT_MAX_PARAMS, AGENT_PARAM_TYPES, type AgentParamType } from '@factory-ai/core/contract';
import { useId } from 'react';
import { newParamDraft, type ParamDraft } from '../agents/agent-draft.js';
import { StateNote } from '../components/StateNote.js';

/**
 * The declared parameters of an agent's prompt template, one bordered group each. Every input is text (the draft
 * converts it); a type change clears the fields the new type does not use, so a stale limit never rides along.
 */

const TYPE_LABELS: Record<AgentParamType, string> = {
    string: 'String',
    integer: 'Integer',
    boolean: 'Boolean',
    enum: 'Enum',
};

function ParamGroup({
    param,
    index,
    invalid,
    onPatch,
    onRemove,
}: {
    param: ParamDraft;
    index: number;
    /** The editor's validation failed: Advanced opens so a hidden field is reachable. */
    invalid: boolean;
    onPatch: (change: Partial<ParamDraft>) => void;
    onRemove: () => void;
}) {
    const ids = useId();
    return (
        <fieldset className="agent-param" aria-label={`Parameter ${index + 1}`}>
            <div className="picker-field">
                <label htmlFor={`${ids}-name`}>Parameter name</label>
                <input
                    id={`${ids}-name`}
                    className="field"
                    type="text"
                    value={param.name}
                    onChange={(event) => onPatch({ name: event.target.value })}
                />
            </div>
            <div className="picker-field">
                <label htmlFor={`${ids}-type`}>Type</label>
                <select
                    id={`${ids}-type`}
                    className="field"
                    value={param.type}
                    onChange={(event) =>
                        onPatch({
                            type: event.target.value as AgentParamType,
                            maxLength: '',
                            pattern: '',
                            values: '',
                            untrusted: false,
                        })
                    }
                >
                    {AGENT_PARAM_TYPES.map((type) => (
                        <option key={type} value={type}>
                            {TYPE_LABELS[type]}
                        </option>
                    ))}
                </select>
            </div>
            <div className="picker-field">
                <label htmlFor={`${ids}-description`}>Description</label>
                <input
                    id={`${ids}-description`}
                    className="field"
                    type="text"
                    value={param.description}
                    onChange={(event) => onPatch({ description: event.target.value })}
                />
            </div>
            <label className="settings-toggle">
                <input
                    type="checkbox"
                    checked={param.required}
                    onChange={(event) => onPatch({ required: event.target.checked })}
                />
                Required
            </label>
            {param.type === 'string' ? (
                <>
                    <div className="picker-field">
                        <label htmlFor={`${ids}-pattern`}>Pattern</label>
                        <input
                            id={`${ids}-pattern`}
                            className="field"
                            type="text"
                            value={param.pattern}
                            onChange={(event) => onPatch({ pattern: event.target.value })}
                        />
                    </div>
                    <details
                        className="picker-advanced"
                        open={invalid || param.untrusted || param.maxLength !== ''}
                    >
                        <summary>Advanced</summary>
                        <label className="settings-toggle">
                            <input
                                type="checkbox"
                                checked={param.untrusted}
                                onChange={(event) => onPatch({ untrusted: event.target.checked })}
                            />
                            Untrusted text
                        </label>
                        <p className="picker-help">
                            Text written outside this agent's configuration, such as a pull request body. It is fenced
                            as data in the prompt and cannot fill a workflow parameter.
                        </p>
                        <div className="picker-field">
                            <label htmlFor={`${ids}-max`}>Max length</label>
                            <input
                                id={`${ids}-max`}
                                className="field"
                                type="text"
                                inputMode="numeric"
                                value={param.maxLength}
                                onChange={(event) => onPatch({ maxLength: event.target.value })}
                            />
                        </div>
                    </details>
                </>
            ) : null}
            {param.type === 'enum' ? (
                <div className="picker-field">
                    <label htmlFor={`${ids}-values`}>Allowed values (one per line)</label>
                    <textarea
                        id={`${ids}-values`}
                        className="field"
                        rows={3}
                        value={param.values}
                        onChange={(event) => onPatch({ values: event.target.value })}
                    />
                </div>
            ) : null}
            <div className="picker-actions action-row">
                <button type="button" className="tertiary" onClick={onRemove}>
                    Remove parameter
                </button>
            </div>
        </fieldset>
    );
}

export function AgentParamsEditor({
    params,
    disabled,
    error,
    onChange,
}: {
    params: ParamDraft[];
    disabled: boolean;
    error: string | undefined;
    onChange: (next: ParamDraft[]) => void;
}) {
    const patch = (key: string, change: Partial<ParamDraft>) =>
        onChange(params.map((p) => (p.key === key ? { ...p, ...change } : p)));
    return (
        <fieldset className="picker-field" disabled={disabled}>
            <legend>Parameters</legend>
            {error === undefined ? null : <StateNote state="error">{error}</StateNote>}
            <p className="picker-help">
                Declare the values a caller passes in. Use them in the template as {'{{param.name}}'}.
            </p>
            {params.map((param, index) => (
                <ParamGroup
                    key={param.key}
                    param={param}
                    index={index}
                    invalid={error !== undefined}
                    onPatch={(change) => patch(param.key, change)}
                    onRemove={() => onChange(params.filter((p) => p.key !== param.key))}
                />
            ))}
            <div className="picker-actions action-row">
                <button
                    type="button"
                    className="tertiary"
                    disabled={params.length >= AGENT_MAX_PARAMS}
                    onClick={() => onChange([...params, newParamDraft()])}
                >
                    Add parameter
                </button>
            </div>
        </fieldset>
    );
}
