import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { type ReactNode, useId } from 'react';

/**
 * The shell of the providers page's form dialogs: the Headless UI `Dialog` (top layer, focus trap, Escape, backdrop) in
 * the picker's width, with an h2 title and the sentence under it. No `<form>` submits: CSP sends `form-action 'none'`.
 * The body mounts only while the dialog is open, so every open starts from a blank draft.
 */
export function DialogFrame({
    open,
    title,
    purpose,
    onClose,
    children,
}: {
    open: boolean;
    title: string;
    purpose?: string;
    onClose: () => void;
    children: (ids: string) => ReactNode;
}) {
    const ids = useId();
    return (
        <Dialog open={open} onClose={onClose} className="dialog-layer" aria-labelledby={`${ids}-title`}>
            <div className="dialog-backdrop" aria-hidden="true" />
            <div className="dialog-position">
                <DialogPanel className="dialog picker">
                    <DialogTitle as="h2" id={`${ids}-title`}>
                        {title}
                    </DialogTitle>
                    {purpose ? <p className="muted">{purpose}</p> : null}
                    {open ? children(ids) : null}
                </DialogPanel>
            </div>
        </Dialog>
    );
}

/** A failed write, said as an alert beside the actions. */
export function SaveFailure({ message }: { message: string | null }) {
    return message ? (
        <p className="status" role="alert">
            {message}
        </p>
    ) : null;
}

/** Cancel and the primary, with the reason the primary waits on the leading edge. */
export function DialogActions({
    ids,
    reason,
    hideHint = false,
    busy,
    primary,
    busyLabel,
    onCancel,
    onPrimary,
}: {
    ids: string;
    reason: string | null;
    /** Disables the primary without repeating the reason, which is said beside its field. */
    hideHint?: boolean;
    busy: boolean;
    primary: string;
    busyLabel: string;
    onCancel: () => void;
    onPrimary: () => void;
}) {
    return (
        <div className="picker-actions action-row">
            {reason && !hideHint && !busy ? (
                <p className="picker-save-hint" id={`${ids}-hint`}>
                    {reason}
                </p>
            ) : null}
            <button type="button" onClick={onCancel} disabled={busy}>
                Cancel
            </button>
            <button
                type="button"
                className="primary"
                disabled={reason !== null || busy}
                aria-describedby={reason && !hideHint ? `${ids}-hint` : undefined}
                onClick={onPrimary}
            >
                {busy ? busyLabel : primary}
            </button>
        </div>
    );
}
