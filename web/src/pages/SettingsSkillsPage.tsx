import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader.js';
import { BuiltinSkillsSection } from '../panels/BuiltinSkillsSection.js';
import { SkillEditor, SKILL_DRAFT_ID, editorKey } from '../panels/SkillEditor.js';
import { SkillsSection, type SkillEditorTarget } from '../panels/SkillsSection.js';
import { useUnsavedChanges } from '../components/UnsavedChangesDialog.js';
import { useSkillLists, type SkillList } from '../settings/useSkillLists.js';
import { useSettingsPage } from './SettingsLayout.js';

/**
 * The Skills section of the settings tree: the member's own skills (Yours) and the organization's,
 * beside the built-ins. This page loads the two stored lists and owns which inline editor is open;
 * `SkillsSection` renders one door of them.
 */

const skillsOf = (list: SkillList) => (list.status === 'ok' ? list.skills : []);

export function SettingsSkillsPage() {
    const { session } = useSettingsPage();
    const { lists, reload } = useSkillLists();
    const [editor, setEditor] = useState<SkillEditorTarget | null>(null);
    const [saving, setSaving] = useState(false);
    // Each opened editor gets the next token; a completion acts on the page only while its token is still the open one.
    const token = useRef(0);
    const isAdmin = session?.role === ADMIN_ROLE;
    const guard = useUnsavedChanges();

    /** Opening a different editor remounts the card, so a dirty draft is asked about first; null closes it. */
    const openEditor = async (next: SkillEditorTarget | null) => {
        const draft =
            editor && (!next || editorKey(next) !== editorKey(editor)) ? guard?.dirtyDraft(SKILL_DRAFT_ID) : null;
        if (draft && guard && !(await guard.confirmDiscard(draft))) return;
        if (next && (!editor || editorKey(next) !== editorKey(editor))) token.current += 1;
        setEditor(next);
    };
    const closeIfCurrent = (own: number) => {
        if (token.current === own) setEditor(null);
    };
    const renderEditor = (target: SkillEditorTarget) => {
        const own = token.current;
        return (
            <SkillEditor
                key={editorKey(target)}
                target={target}
                onClose={() => closeIfCurrent(own)}
                onBusyChange={(busy) => token.current === own && setSaving(busy)}
                onChanged={(doors) => void reload(doors)}
            />
        );
    };

    return (
        <>
            <PageHeader title="Skills" description="Instructions your agents can use in a task." />
            <SkillsSection
                door="workspace"
                list={lists.workspace}
                canWrite
                canPromote={isAdmin}
                organizationNames={skillsOf(lists.org).map((skill) => skill.name)}
                workspaceRows={skillsOf(lists.workspace)}
                editor={editor}
                onEditor={(next) => void openEditor(next)}
                renderEditor={renderEditor}
                locked={saving}
                onChanged={(doors) => void reload(doors)}
            />
            <SkillsSection
                door="org"
                list={lists.org}
                canWrite={isAdmin}
                canPromote={false}
                organizationNames={[]}
                workspaceRows={skillsOf(lists.workspace)}
                editor={editor}
                onEditor={(next) => void openEditor(next)}
                renderEditor={renderEditor}
                locked={saving}
                onChanged={(doors) => void reload(doors)}
            />
            <BuiltinSkillsSection isAdmin={isAdmin} />
        </>
    );
}
