import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { createOrgSubagent, type OrgSubagent, orgSubagentFile, saveOrgSubagent } from '../api/orgSubagents.js';
import { UNSAVED_CHANGES_LABEL } from '../components/SettingsSaveActions.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';
import { useGuardedDraft } from '../components/UnsavedChangesDialog.js';

export const SUBAGENT_DRAFT_ID = 'subagent-editor';

const TEMPLATE =
    '---\nname: subagent-name\ndescription: What it is for, so that a task can choose it.\n---\n\nInstructions the subagent follows.\n';

type File = { version: number; content: string };

/** The stored file of `id`, or the template of a new one; `problem` is a read that failed. */
function useFile(id: string | null) {
    const [file, setFile] = useState<File | null>(id === null ? { version: 0, content: TEMPLATE } : null);
    const [problem, setProblem] = useState<string | null>(null);
    useEffect(() => {
        if (id === null) return;
        let alive = true;
        void orgSubagentFile(id).then((read) => {
            if (!alive) return;
            if (read.ok) setFile(read.value);
            else setProblem(read.error);
        });
        return () => {
            alive = false;
        };
    }, [id]);
    return { file, problem };
}

/** The field and its save bar. A refusal keeps the draft and is shown in the board's words. */
function FileForm({
    subagent,
    file,
    busy,
    onBusy,
    onSaved,
}: {
    subagent: OrgSubagent | null;
    file: File;
    busy: boolean;
    onBusy: (busy: boolean) => void;
    onSaved: (message: string) => void;
}) {
    const [draft, setDraft] = useState(file.content);
    const [problem, setProblem] = useState<string | null>(null);
    const fieldId = useId();
    const dirty = draft !== file.content;
    const discard = useCallback(() => setDraft(file.content), [file]);
    const label = subagent ? `“${subagent.name}”` : 'the new subagent';
    useGuardedDraft(useMemo(() => ({ id: SUBAGENT_DRAFT_ID, label, dirty, discard }), [label, dirty, discard]));

    const save = async () => {
        onBusy(true);
        setProblem(null);
        const saved = await (subagent ? saveOrgSubagent(subagent.id, draft, file.version) : createOrgSubagent(draft));
        onBusy(false);
        if (!saved.ok) return setProblem(saved.error);
        onSaved(subagent ? `Saved “${subagent.name}”.` : 'Created the subagent.');
    };

    return (
        <>
            <div className="skill-editor-body">
                <label className="skill-field" htmlFor={fieldId}>
                    Agent file
                </label>
                <textarea
                    id={fieldId}
                    className="mono"
                    value={draft}
                    spellCheck={false}
                    disabled={busy}
                    onChange={(event) => {
                        setDraft(event.target.value);
                        setProblem(null);
                    }}
                />
                {problem ? <StateNote state="error">{problem}</StateNote> : null}
            </div>
            {dirty ? (
                <div className="skill-savebar action-row">
                    <span className="settings-dirty">{UNSAVED_CHANGES_LABEL}</span>
                    <button type="button" disabled={busy} onClick={discard}>
                        Discard
                    </button>
                    <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
                        {subagent ? 'Save' : 'Create subagent'}
                    </button>
                </div>
            ) : null}
        </>
    );
}

/** What fills the card until the form can: the loading rows, the failed read, or a member's plain text. */
function FileText({ file, problem }: { file: File | null; problem: string | null }) {
    if (problem) return <StateNote state="error">{problem}</StateNote>;
    if (file === null) return <Skeleton shape="rows" label="Loading the subagent…" />;
    return <pre className="skill-view-source">{file.content}</pre>;
}

/** The file of one subagent under its row, or of a new one above the table: a form for an admin, text for a member. */
export function SubagentEditor({
    subagent,
    canWrite,
    busy,
    onBusy,
    onClose,
    onSaved,
}: {
    /** Null writes a new one. */
    subagent: OrgSubagent | null;
    canWrite: boolean;
    /** The page's write in flight: it holds every control, so that no other editor opens under a save. */
    busy: boolean;
    onBusy: (busy: boolean) => void;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    const { file, problem } = useFile(subagent?.id ?? null);
    const title = subagent ? subagent.name : 'New subagent';
    return (
        <section className="skill-editor" aria-label={title}>
            <div className="skill-editor-head">
                <strong>{title}</strong>
                <div className="skill-editor-head-actions">
                    <button type="button" aria-label="Close editor" disabled={busy} onClick={onClose}>
                        ✕
                    </button>
                </div>
            </div>
            {file && canWrite ? (
                <FileForm subagent={subagent} file={file} busy={busy} onBusy={onBusy} onSaved={onSaved} />
            ) : (
                <div className="skill-editor-body">
                    <FileText file={file} problem={problem} />
                </div>
            )}
        </section>
    );
}
