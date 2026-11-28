import type { ExecutorType } from '@factory-ai/core';
import { FieldError, RunnerManaged } from '../components/executor-dialog-parts.js';
import { JsonEditor } from '../components/JsonEditor.js';
import {
    CONFIG_TESTED_NOTE,
    EXECUTOR_TYPE_META,
    FORMAT_JSON_LABEL,
    formatConfig,
    type ConfigParse,
    runnerManagedSettings,
} from '../workspace/executors.js';

/**
 * Advanced: the executor's stored configuration as JSON, edited as text, with Format JSON and the settings the runner
 * manages. The card's model and this text's `model` are one setting; the dialog keeps them together.
 */
export function ExecutorAdvanced({
    ids,
    agent,
    text,
    parsed,
    onText,
    onFormat,
}: {
    ids: string;
    agent: ExecutorType;
    text: string;
    parsed: ConfigParse;
    onText: (text: string) => void;
    onFormat: (formatted: string) => void;
}) {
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
                </div>
            </div>
            <RunnerManaged keys={parsed.ok ? runnerManagedSettings(agent, parsed.value) : []} />
        </details>
    );
}
