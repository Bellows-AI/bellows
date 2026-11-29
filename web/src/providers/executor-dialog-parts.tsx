import { StateNote } from '../components/StateNote.js';
import { RUNNER_MANAGED_NOTE } from '../workspace/executors.js';

/** The executor dialog's shared presentational parts; providers/ExecutorDialog.tsx owns the draft. */

/** A field's own error, below its help. */
export function FieldError({ id, error }: { id: string; error: string | null }) {
    return error ? (
        <StateNote state="error" id={id}>
            {error}
        </StateNote>
    ) : null;
}

/** The settings in the configuration the runner will not honor, by key path — never by value. */
export function RunnerManaged({ keys }: { keys: readonly string[] }) {
    if (keys.length === 0) return null;
    return (
        <div className="banner-warn picker-managed">
            <p>{RUNNER_MANAGED_NOTE}</p>
            <ul>
                {keys.map((key) => (
                    <li key={key}>
                        <code>{key}</code>
                    </li>
                ))}
            </ul>
        </div>
    );
}
