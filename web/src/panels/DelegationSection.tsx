import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { useEffect, useId, useRef, useState } from 'react';
import { readOrgDelegation, writeOrgDelegation } from '../api/orgDelegation.js';
import type { Session } from '../api/useSession.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';

const HTTP_CLIENT_ERROR = 400;
const HTTP_SERVER_ERROR = 500;

export const SUBTASKS_NOTE = 'Read-only subtasks are always allowed: a subtask is part of the task that starts it.';

export const DELEGATION_NOTE =
    'A change applies to the next call: one already admitted may still finish, and tasks already running go on.';

/**
 * Whether a repository-free task may start and steer other tasks (never its read-only subtasks), under Settings → Organization → Variables
 * (docs/orchestration.md). Every member reads the value; only an administrator has the switch. A failed read is an
 * error line, never "on" or "off".
 */
export function DelegationSection({ session }: { session: Session | null }) {
    const ids = useId();
    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const isAdmin = session?.role === ADMIN_ROLE;

    // One read at a time: Try again is ignored while a read runs.
    const reading = useRef(false);

    /** Reads the setting. A failure leaves the value unknown; `keepError` keeps the sentence of the write that led here. */
    const read = async ({ signal, keepError = false }: { signal?: AbortSignal; keepError?: boolean } = {}) => {
        reading.current = true;
        const result = await readOrgDelegation(signal);
        reading.current = false;
        if (result.ok) {
            setEnabled(result.enabled);
            if (!keepError) setError(null);
        } else if (!result.aborted) {
            setEnabled(null);
            setError(result.error);
        }
    };

    useEffect(() => {
        const controller = new AbortController();
        void read({ signal: controller.signal });
        return () => controller.abort();
    }, []);

    const change = async (next: boolean) => {
        setBusy(true);
        const result = await writeOrgDelegation(next);
        if (result.ok) {
            setEnabled(result.enabled);
            setError(null);
        } else if (!result.unauthenticated) {
            setError(result.error);
            // A refusal the board sent (4xx) leaves the confirmed value. Any other failure may have been saved without
            // an answer: show neither value until the setting is read again.
            if (
                result.status === undefined ||
                result.status < HTTP_CLIENT_ERROR ||
                result.status >= HTTP_SERVER_ERROR
            ) {
                setEnabled(null);
                await read({ keepError: true });
            }
        }
        setBusy(false);
    };

    const retry = () => {
        if (!reading.current) void read();
    };

    return (
        <section className="panel" aria-labelledby={`${ids}-title`}>
            <h2 id={`${ids}-title`}>Task delegation</h2>
            {error ? <StateNote state="error">{error}</StateNote> : null}
            {enabled === null ? (
                error ? (
                    <button type="button" className="tertiary" onClick={retry}>
                        Try again
                    </button>
                ) : (
                    <Skeleton shape="rows" rows={1} label="Loading…" />
                )
            ) : (
                <>
                    {isAdmin ? (
                        <label className="settings-toggle">
                            <input
                                type="checkbox"
                                role="switch"
                                className="switch"
                                aria-checked={enabled}
                                checked={enabled}
                                disabled={busy}
                                onChange={() => void change(!enabled)}
                            />
                            Repository-free tasks may start and steer other tasks
                        </label>
                    ) : (
                        <p>
                            {enabled
                                ? 'Repository-free tasks may start and steer other tasks.'
                                : 'Repository-free tasks may not start or steer other tasks.'}
                        </p>
                    )}
                    <p className="muted">{SUBTASKS_NOTE}</p>
                    <p className="muted">{DELEGATION_NOTE}</p>
                </>
            )}
        </section>
    );
}
