import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';

/** The sentence a default executor's Remove answers with: a default is never removed from under the tasks that name no executor. */
export const defaultRemovalNotice = (name: string): string =>
    `“${name}” is a default executor. Make another executor the default first.`;

/** The answer to Remove on a default executor: why it is refused, and OK. Nothing was written. */
export function DefaultExecutorNotice({ name, onClose }: { name: string | null; onClose: () => void }) {
    return (
        <Dialog open={name !== null} onClose={onClose} className="dialog-layer">
            <DialogBackdrop className="dialog-backdrop" />
            <div className="dialog-position">
                <DialogPanel className="dialog task-remove">
                    <DialogTitle as="h2" className="task-remove-title">
                        Can’t remove a default
                    </DialogTitle>
                    <p>{name === null ? '' : defaultRemovalNotice(name)}</p>
                    <div className="task-remove-actions">
                        <button type="button" className="primary" onClick={onClose}>
                            OK
                        </button>
                    </div>
                </DialogPanel>
            </div>
        </Dialog>
    );
}
