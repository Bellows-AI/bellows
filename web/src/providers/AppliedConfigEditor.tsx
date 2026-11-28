import type { ExecutorType, NameSource, ProviderConnectionScope, UsedName } from '@factory-ai/core';
import { FieldError, RunnerManaged } from '../components/executor-dialog-parts.js';
import { JsonEditor } from '../components/JsonEditor.js';
import { StateNote } from '../components/StateNote.js';
import {
    CONFIG_TESTED_NOTE,
    type ConfigParse,
    EXECUTOR_TYPE_META,
    FORMAT_JSON_LABEL,
    formatConfig,
    runnerManagedSettings,
} from '../workspace/executors.js';
import { type NamesRead, useUsedNames } from './useUsedNames.js';

export const RESET_TO_GENERATED_LABEL = 'Reset to generated';

/** The amber line for a name nothing resolves: where to add it. */
export const NAME_NOT_SET = 'not set: add it in Workspace or Organization variables';
const NAME_MALFORMED = 'not a reference: write {env:NAME} or {provider:NAME} alone as the value';

const RESOLVED_IN: Record<Exclude<NameSource, 'not set'>, string> = {
    repository: '✓ variable · your repository',
    workspace: '✓ variable · your workspace',
    organization: '✓ variable · organization',
    provider: '✓ provider key',
};

/** One name's check, by name and source; a value never reaches this. */
function NameRow({ entry }: { entry: UsedName }) {
    const unset = entry.resolvesIn === 'not set';
    const text = unset ? (entry.kind === 'malformed' ? NAME_MALFORMED : NAME_NOT_SET) : RESOLVED_IN[entry.resolvesIn];
    return (
        <li className={unset ? 'name-used unset' : 'name-used'}>
            <code>{entry.name}</code> <span>{text}</span>
        </li>
    );
}

function NamesUsed({ read }: { read: NamesRead }) {
    return (
        <div className="picker-field names-used">
            <span className="model-label">Names used</span>
            {read.state === 'error' ? (
                <StateNote state="error">Couldn’t check the names: {read.error}</StateNote>
            ) : read.state === 'ready' && read.names.length > 0 ? (
                <ul aria-label="Names used">
                    {read.names.map((entry) => (
                        <NameRow key={`${entry.kind}:${entry.name}`} entry={entry} />
                    ))}
                </ul>
            ) : (
                <p className="picker-help">
                    {read.state === 'loading' ? 'Checking…' : 'The configuration references no variable or key.'}
                </p>
            )}
            {read.state === 'ready' && read.note ? <p className="picker-help">{read.note}</p> : null}
            <p className="picker-help">
                A check, not an editor: add or change variables in Workspace or Organization variables.
            </p>
        </div>
    );
}

/**
 * Advanced: the configuration the runner will get — the generated part (model, the provider’s key as `{provider:NAME}`)
 * over the executor’s own keys — edited as text, with the names it references checked beneath. The dialog keeps the
 * text and the card’s fields together; a save stores only the own keys.
 */
export function AppliedConfigEditor({
    ids,
    agent,
    scope,
    text,
    parsed,
    onText,
    onFormat,
    onReset,
}: {
    ids: string;
    agent: ExecutorType;
    scope: ProviderConnectionScope;
    text: string;
    parsed: ConfigParse;
    onText: (text: string) => void;
    onFormat: (formatted: string) => void;
    onReset: () => void;
}) {
    const names = useUsedNames(scope, parsed.ok ? parsed.value : null);
    return (
        <details className="picker-advanced">
            <summary>Advanced</summary>
            <div className="picker-field">
                <label htmlFor={`${ids}-config`}>Configuration JSON</label>
                <JsonEditor
                    id={`${ids}-config`}
                    value={text}
                    onChange={onText}
                    invalid={!parsed.ok}
                    describedBy={`${ids}-config-help`}
                />
                <p className="picker-help" id={`${ids}-config-help`}>
                    The configuration applied to the runner. Keys and secrets appear by name, never by value.{' '}
                    {EXECUTOR_TYPE_META[agent].configHelp} {CONFIG_TESTED_NOTE}
                </p>
                <FieldError id={`${ids}-config-error`} error={parsed.ok ? null : parsed.error} />
                <div className="picker-field-actions">
                    <button
                        type="button"
                        disabled={!parsed.ok}
                        onClick={() => {
                            const formatted = formatConfig(text);
                            if (formatted !== null) onFormat(formatted);
                        }}
                    >
                        {FORMAT_JSON_LABEL}
                    </button>
                    <button type="button" onClick={onReset}>
                        {RESET_TO_GENERATED_LABEL}
                    </button>
                </div>
            </div>
            <NamesUsed read={names} />
            <RunnerManaged keys={parsed.ok ? runnerManagedSettings(agent, parsed.value) : []} />
        </details>
    );
}
