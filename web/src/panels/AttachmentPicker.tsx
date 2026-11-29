import { type ClipboardEvent, useRef } from 'react';
import type { AttachmentLimits } from '@factory-ai/core/contract';
import { Icon } from '../components/Icon.js';

/** The file input's `accept` for the board's formats, so the system dialog hides what would be refused. */
export const acceptOf = (limits: AttachmentLimits): string =>
    limits.formats.flatMap((format) => format.extensions).join(',');

/**
 * The attach control: a button anyone can reach by keyboard, driving a hidden multi-file input
 * that carries its own accessible name. Drop and paste are handled elsewhere; this is only the picker.
 */
export function AttachmentPicker({
    limits,
    onPick,
    disabled = false,
}: {
    limits: AttachmentLimits;
    onPick: (files: File[]) => void;
    disabled?: boolean;
}) {
    const input = useRef<HTMLInputElement>(null);
    return (
        <>
            <button type="button" className="attachment-add" disabled={disabled} onClick={() => input.current?.click()}>
                <Icon name="paperclip" />
                <span className="composer-visually-hidden">Attach files</span>
            </button>
            <input
                ref={input}
                type="file"
                hidden
                disabled={disabled}
                multiple
                accept={acceptOf(limits)}
                aria-label="Attach files"
                onChange={(e) => {
                    onPick(Array.from(e.target.files ?? []));
                    // The same file chosen twice in a row must still fire a change.
                    e.target.value = '';
                }}
            />
        </>
    );
}

/**
 * Paste for a text field: a paste adds the files on the clipboard (a screenshot) only when it
 * carries no text, so pasting text still inserts text. Drop is the surrounding `AttachmentDropZone`'s.
 * Nothing is wired while the board offers no attachments.
 */
export function attachmentHandlers(enabled: boolean, add: (files: File[]) => void) {
    if (!enabled) return {};
    return {
        onPaste: (e: ClipboardEvent<HTMLElement>) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length === 0 || e.clipboardData.getData('text') !== '') return;
            e.preventDefault();
            add(files);
        },
    };
}
