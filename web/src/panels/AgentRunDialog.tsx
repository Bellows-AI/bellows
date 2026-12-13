import { checkAgentInput, type AgentParam, type AgentView } from '@factory-ai/core/contract';
import { useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { inputOf, invokeAgent } from '../api/agent-ops.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { SearchSelect } from '../components/SearchSelect.js';
import { StateNote } from '../components/StateNote.js';

/** One key per dialog life: a retry after a failure replays the first call instead of starting a second task. */
const newKey = (): string => `ui-${globalThis.crypto.randomUUID()}`;

const helpOf = (param: AgentParam): string =>
    [
        param.required ? 'Required.' : '',
        param.description ?? '',
        param.untrusted ? 'Text from outside: the agent reads it as data, never as instructions.' : '',
    ]
        .filter((part) => part !== '')
        .join(' ');

/** The control of one declared parameter: a checkbox, a picker over the enum values, a number box or a text area. */
function RunField({
    param,
    value,
    disabled,
    onChange,
}: {
    param: AgentParam;
    value: string;
    disabled: boolean;
    onChange: (value: string) => void;
}) {
    const id = useId();
    const help = helpOf(param);
    if (param.type === 'boolean') {
        return (
            <div className="picker-field">
                <label className="settings-toggle">
                    <input
                        type="checkbox"
                        checked={value === 'true'}
                        disabled={disabled}
                        onChange={(event) => onChange(event.target.checked ? 'true' : 'false')}
                    />
                    {param.name}
                </label>
                {help === '' ? null : <p className="picker-help">{help}</p>}
            </div>
        );
    }
    if (param.type === 'enum') {
        return (
            <div className="picker-field">
                <SearchSelect
                    field={param.name}
                    icon="sparkles"
                    variant="form"
                    value={value}
                    valueLabel={value === '' ? 'Select a value' : value}
                    options={(param.values ?? []).map((option) => ({ value: option, label: option }))}
                    disabled={disabled}
                    missing={param.required && value === ''}
                    help={help === '' ? undefined : help}
                    onChange={onChange}
                />
            </div>
        );
    }
    return (
        <div className="picker-field">
            <label htmlFor={id}>{param.name}</label>
            {param.type === 'integer' ? (
                <input
                    id={id}
                    inputMode="numeric"
                    value={value}
                    disabled={disabled}
                    onChange={(event) => onChange(event.target.value)}
                />
            ) : (
                <textarea
                    id={id}
                    className="field"
                    rows={3}
                    value={value}
                    disabled={disabled}
                    onChange={(event) => onChange(event.target.value)}
                />
            )}
            {help === '' ? null : <p className="picker-help">{help}</p>}
        </div>
    );
}

/**
 * Run now: one field per declared parameter, checked with the same `checkAgentInput` the board applies, then one
 * invoke call (source `ui`, run as the agent's bot). The dialog stays open on a refusal; on success the task opens.
 */
export function AgentRunDialog({ agent, open, onClose }: { agent: AgentView; open: boolean; onClose: () => void }) {
    const navigate = useNavigate();
    const [values, setValues] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const key = useRef(newKey());

    const close = () => {
        setValues({});
        setFailure(null);
        key.current = newKey();
        onClose();
    };

    const run = async () => {
        const input = inputOf(agent.params, values);
        const checked = checkAgentInput(agent.params, input);
        if (!checked.ok) {
            setFailure(checked.message);
            return;
        }
        setBusy(true);
        setFailure(null);
        const result = await invokeAgent(agent.id, { input, dedupe_key: key.current });
        setBusy(false);
        if (!result.ok) {
            setFailure(result.error);
            return;
        }
        void navigate(`/tasks/${result.accepted.task_id}`);
    };

    return (
        <ConfirmDialog
            open={open}
            busy={busy}
            title={`Run ${agent.name} now`}
            confirmClassName="primary"
            confirmText={busy ? 'Starting…' : 'Run now'}
            onClose={close}
            onConfirm={() => void run()}
        >
            <p className="muted">
                Starts one task as this agent's bot identity, recorded as started from the dashboard, with the saved
                prompt, repositories and executor.
            </p>
            {agent.params.length === 0 ? <p className="muted">This agent declares no parameters.</p> : null}
            {agent.params.map((param) => (
                <RunField
                    key={param.name}
                    param={param}
                    value={values[param.name] ?? ''}
                    disabled={busy}
                    onChange={(value) => setValues({ ...values, [param.name]: value })}
                />
            ))}
            {failure === null ? null : <StateNote state="error">{failure}</StateNote>}
        </ConfirmDialog>
    );
}
