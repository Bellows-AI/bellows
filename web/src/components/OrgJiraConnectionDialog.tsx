import { useState } from 'react';
import type { OrgConnectionInput } from '../api/connections.js';
import { DialogActions, DialogFrame, SaveFailure } from '../providers/DialogFrame.js';

export const ADD_ORG_JIRA_LABEL = 'Add organization Jira connection';
export const TOKEN_HELP =
    'A scoped API token of an Atlassian service account. Bellows checks it with Jira and never shows it again.';

/** Which dialog is open: adding the organization's Jira connection, or replacing the token of one. */
export type OrgJiraDialogMode = { kind: 'add' } | { kind: 'rotate'; id: string; site: string; email: string };

type SaveOrgJira = (fields: OrgConnectionInput) => Promise<string | null>;

/** Why the primary waits: the first field still empty, in the order the fields read. */
const reasonOf = (mode: OrgJiraDialogMode, fields: OrgConnectionInput): string | null => {
    if (mode.kind === 'add' && fields.site === '') return 'Enter the Jira site.';
    if (fields.email === '') return 'Enter the service account email.';
    if (fields.token === '') return 'Paste the API token.';
    return null;
};

/**
 * Adds the organization's Jira connection, or replaces its token. The token field is write-only: it starts empty, is
 * cleared after a refusal, and is gone with the form when the dialog closes, so a saved token is never shown again.
 * `onSave` resolves to the board's refusal, shown as sent, or to null, when the page closes the dialog.
 */
export function OrgJiraConnectionDialog({
    mode,
    onClose,
    onSave,
}: {
    mode: OrgJiraDialogMode | null;
    onClose: () => void;
    onSave: SaveOrgJira;
}) {
    return (
        <DialogFrame
            open={mode !== null}
            title={mode?.kind === 'rotate' ? `Replace token for ${mode.site}` : ADD_ORG_JIRA_LABEL}
            onClose={onClose}
        >
            {(ids) =>
                mode ? (
                    <OrgJiraForm
                        key={mode.kind === 'rotate' ? mode.id : 'add'}
                        ids={ids}
                        mode={mode}
                        onClose={onClose}
                        onSave={onSave}
                    />
                ) : null
            }
        </DialogFrame>
    );
}

function OrgJiraForm({
    ids,
    mode,
    onClose,
    onSave,
}: {
    ids: string;
    mode: OrgJiraDialogMode;
    onClose: () => void;
    onSave: SaveOrgJira;
}) {
    const [site, setSite] = useState(mode.kind === 'rotate' ? mode.site : '');
    const [email, setEmail] = useState(mode.kind === 'rotate' ? mode.email : '');
    const [token, setToken] = useState('');
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const fields = { site: site.trim(), email: email.trim(), token };
    const save = async () => {
        setBusy(true);
        setFailure(null);
        const refusal = await onSave(fields);
        setBusy(false);
        if (refusal !== null) {
            setFailure(refusal);
            setToken('');
        }
    };
    return (
        <>
            {mode.kind === 'add' ? (
                <div className="picker-field">
                    <label htmlFor={`${ids}-site`}>Jira site</label>
                    <input
                        id={`${ids}-site`}
                        className="field"
                        type="text"
                        placeholder="example.atlassian.net"
                        value={site}
                        disabled={busy}
                        onChange={(e) => setSite(e.target.value)}
                    />
                </div>
            ) : null}
            <div className="picker-field">
                <label htmlFor={`${ids}-email`}>Service account email</label>
                <input
                    id={`${ids}-email`}
                    className="field"
                    type="email"
                    value={email}
                    disabled={busy}
                    onChange={(e) => setEmail(e.target.value)}
                />
            </div>
            <div className="picker-field">
                <label htmlFor={`${ids}-token`}>API token</label>
                <input
                    id={`${ids}-token`}
                    className="field"
                    type="password"
                    autoComplete="off"
                    value={token}
                    disabled={busy}
                    aria-describedby={`${ids}-token-help`}
                    onChange={(e) => setToken(e.target.value)}
                />
                <p className="picker-help" id={`${ids}-token-help`}>
                    {TOKEN_HELP}
                </p>
            </div>
            <SaveFailure message={failure} />
            <DialogActions
                ids={ids}
                reason={reasonOf(mode, fields)}
                busy={busy}
                primary={mode.kind === 'rotate' ? 'Replace token' : 'Save connection'}
                busyLabel="Checking the token…"
                onCancel={onClose}
                onPrimary={() => void save()}
            />
        </>
    );
}
