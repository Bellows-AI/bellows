import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { deleteOrgSubagent, enableOrgSubagent, listOrgSubagents, type OrgSubagent } from '../api/orgSubagents.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { RowActions } from '../components/RowActions.js';
import { ScrollRegion } from '../components/ScrollRegion.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';
import { useUnsavedChanges } from '../components/UnsavedChangesDialog.js';
import { SUBAGENT_DRAFT_ID, SubagentEditor } from '../panels/SubagentEditor.js';
import { useSettingsPage } from './SettingsLayout.js';

/** Name, Description, Updated, Enabled; an admin has Actions too. */
const MEMBER_COLUMNS = 4;
const DATE_LENGTH = 10;
/** The open editor of a subagent that does not exist yet. */
const NEW = 'new';

/** `rows` is the last list that was read, null before the first; `error` is the newest read's, when it failed. */
type List = { rows: OrgSubagent[] | null; error: string | null };

/** The list, read on mount and after each write; a failed read keeps the rows, and an open editor with them. */
/** What a confirmed write did to the rows. */
type RowChange = (rows: OrgSubagent[]) => OrgSubagent[];

function useOrgSubagents() {
    const [list, setList] = useState<List>({ rows: null, error: null });
    const alive = useRef(true);
    // Counts reads and confirmed writes: a read that a later one overtook would bring old rows back.
    const latest = useRef(0);
    const reload = useCallback(async () => {
        const turn = ++latest.current;
        const read = await listOrgSubagents();
        if (!alive.current || turn !== latest.current) return;
        setList((held) => (read.ok ? { rows: read.value, error: null } : { ...held, error: read.error }));
    }, []);
    const apply = (change: RowChange) => {
        latest.current += 1;
        setList((held) => ({ ...held, rows: held.rows && change(held.rows) }));
    };
    useEffect(() => {
        alive.current = true;
        void reload();
        return () => {
            alive.current = false;
        };
    }, [reload]);
    return { ...list, reload, apply };
}

function SubagentRow({
    subagent,
    canWrite,
    busy,
    open,
    onOpen,
    onToggle,
    onDelete,
}: {
    subagent: OrgSubagent;
    canWrite: boolean;
    busy: boolean;
    open: boolean;
    onOpen: () => void;
    onToggle: () => void;
    onDelete: () => void;
}) {
    const { name, description, model, enabled, updatedAt } = subagent;
    return (
        <tr className="row-link">
            <td data-label="Name">
                <button
                    type="button"
                    className="tertiary row-link-target mono"
                    title={name}
                    aria-expanded={open}
                    disabled={busy}
                    onClick={onOpen}
                >
                    {name}
                </button>
            </td>
            <td data-label="Description">
                <span className="skill-description" title={description ?? undefined}>
                    {description}
                </span>
                {model ? <p className="skill-note mono">{model}</p> : null}
            </td>
            <td data-label="Updated" className="muted">
                {updatedAt.slice(0, DATE_LENGTH)}
            </td>
            <td data-label="Enabled">
                <label className="settings-toggle">
                    <input
                        type="checkbox"
                        role="switch"
                        aria-checked={enabled}
                        className="switch"
                        checked={enabled}
                        disabled={!canWrite || busy}
                        aria-label={`Enable ${name}`}
                        onChange={onToggle}
                    />
                </label>
            </td>
            {canWrite ? (
                <td data-label="Actions">
                    <RowActions
                        rowName={name}
                        primary={null}
                        actions={[{ label: 'Delete', onSelect: onDelete, danger: true }]}
                        disabled={busy}
                    />
                </td>
            ) : null}
        </tr>
    );
}

/**
 * The writes a row makes: one at a time, each with its status line or its refusal. A confirmed write changes the rows at once,
 * so they are right even when the read after it fails; the controls stay held until that read ends. Answers whether the
 * write went through.
 */
function useRowWrites({ reload, apply }: Pick<ReturnType<typeof useOrgSubagents>, 'reload' | 'apply'>) {
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState('');
    const [problem, setProblem] = useState<string | null>(null);
    const write = async (
        run: () => Promise<{ ok: true } | { ok: false; error: string }>,
        done: string,
        change: RowChange
    ) => {
        setBusy(true);
        setStatus('');
        setProblem(null);
        const result = await run();
        if (result.ok) {
            apply(change);
            setStatus(done);
        } else setProblem(result.error);
        await reload();
        setBusy(false);
        return result.ok;
    };
    return { busy, setBusy, status, problem, setStatus, write };
}

/** The rows to show: an open one that somebody else deleted stays, with its draft, until its editor is closed. */
const withOpen = (rows: OrgSubagent[] | null, open: OrgSubagent | null) =>
    open && rows?.every(({ id }) => id !== open.id) ? [...rows, open] : rows;

/** The organization's subagents: an admin edits them in place, a member reads them. */
export function SettingsSubagentsPage() {
    const { session } = useSettingsPage();
    const canWrite = session?.role === ADMIN_ROLE;
    const { rows, error, reload, apply } = useOrgSubagents();
    const { busy, setBusy, status, problem, setStatus, write } = useRowWrites({ reload, apply });
    const [open, setOpen] = useState<OrgSubagent | typeof NEW | null>(null);
    const [deleting, setDeleting] = useState<OrgSubagent | null>(null);
    const guard = useUnsavedChanges();
    const openRow = open === NEW ? null : open;
    const shown = withOpen(rows, openRow);

    /** Opens one editor and closes the other; a draft that would be lost is asked about first. */
    const show = async (next: typeof open) => {
        const draft = guard?.dirtyDraft(SUBAGENT_DRAFT_ID);
        if (draft && guard && !(await guard.confirmDiscard(draft))) return;
        setStatus('');
        setOpen(next);
    };
    const saved = (message: string) => {
        setOpen(null);
        setStatus(message);
        void reload();
    };
    const remove = async (subagent: OrgSubagent) => {
        setDeleting(null);
        const done = await write(
            () => deleteOrgSubagent(subagent.id),
            `Deleted “${subagent.name}”.`,
            (held) => held.filter(({ id }) => id !== subagent.id)
        );
        if (done && openRow?.id === subagent.id) setOpen(null);
    };
    const toggle = ({ id, name, enabled }: OrgSubagent) =>
        write(
            () => enableOrgSubagent(id, !enabled),
            `${enabled ? 'Disabled' : 'Enabled'} “${name}”.`,
            (held) => held.map((row) => (row.id === id ? { ...row, enabled: !enabled } : row))
        );
    const editor = (subagent: OrgSubagent | null) => (
        <SubagentEditor
            subagent={subagent}
            canWrite={canWrite}
            busy={busy}
            onBusy={setBusy}
            onClose={() => void show(null)}
            onSaved={saved}
        />
    );

    return (
        <>
            <PageHeader title="Subagents" description="Helpers every task of the organization can start." />
            <section className="panel">
                <div className="panel-head">
                    <h2>Organization</h2>
                    {canWrite ? (
                        <button type="button" className="skill-add" disabled={busy} onClick={() => void show(NEW)}>
                            <Icon name="plus" />
                            New subagent
                        </button>
                    ) : null}
                </div>
                {open === NEW ? editor(null) : null}
                {rows === null && error === null ? <Skeleton shape="rows" label="Loading subagents…" /> : null}
                {error ? <StateNote state="error">{error}</StateNote> : null}
                {error === null && shown?.length === 0 ? <StateNote state="empty">No subagents yet.</StateNote> : null}
                {shown && shown.length > 0 ? (
                    <ScrollRegion className="table-wrap" aria-label="Organization subagents">
                        <table className="data data-compact table-cards">
                            <thead>
                                <tr>
                                    <th scope="col">Name</th>
                                    <th scope="col">Description</th>
                                    <th scope="col">Updated</th>
                                    <th scope="col">Enabled</th>
                                    {canWrite ? (
                                        <th scope="col">
                                            <span className="muted">Actions</span>
                                        </th>
                                    ) : null}
                                </tr>
                            </thead>
                            <tbody>
                                {shown.map((subagent) => (
                                    <Fragment key={subagent.id}>
                                        <SubagentRow
                                            subagent={subagent}
                                            canWrite={canWrite}
                                            busy={busy}
                                            open={openRow?.id === subagent.id}
                                            onOpen={() => void show(openRow?.id === subagent.id ? null : subagent)}
                                            onToggle={() => void toggle(subagent)}
                                            onDelete={() => setDeleting(subagent)}
                                        />
                                        {openRow?.id === subagent.id ? (
                                            <tr>
                                                <td colSpan={canWrite ? MEMBER_COLUMNS + 1 : MEMBER_COLUMNS}>
                                                    {editor(subagent)}
                                                </td>
                                            </tr>
                                        ) : null}
                                    </Fragment>
                                ))}
                            </tbody>
                        </table>
                    </ScrollRegion>
                ) : null}
                <p className="muted" role="status">
                    {status}
                </p>
                {problem ? <StateNote state="error">{problem}</StateNote> : null}
            </section>
            {deleting ? (
                <ConfirmDialog
                    open
                    busy={busy}
                    title={`Delete “${deleting.name}”?`}
                    confirmClassName="chat-remove"
                    confirmText="Delete subagent"
                    onClose={() => setDeleting(null)}
                    onConfirm={() => void remove(deleting)}
                >
                    <p className="muted">
                        New tasks can no longer start it, and its saved versions are gone. Tasks that already use it
                        keep their instructions.
                    </p>
                </ConfirmDialog>
            ) : null}
        </>
    );
}
