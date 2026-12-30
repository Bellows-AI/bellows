import { ADMIN_ROLE } from '@factory-ai/core/contract';
import type { ReactNode } from 'react';
import { Navigate, NavLink, Outlet, Route } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';
import { AuditLogSection } from '../panels/AuditLogSection.js';
import { DelegationSection } from '../panels/DelegationSection.js';
import { EnvVarsSection } from '../panels/EnvVarsSection.js';
import { MembersSection } from '../panels/MembersSection.js';
import { RetentionSection } from '../panels/RetentionSection.js';
import { NotificationSubscriptionsSection } from '../panels/NotificationSubscriptionsSection.js';
import { type OrganizationTab, organizationTabs } from '../settings/organization-tabs.js';
import { useSettingsPage } from './SettingsLayout.js';

/**
 * The Organization section of the settings tree: one tab per concern, each its own address under
 * `/settings/organization` so a tab is a real navigation (the unsaved-variables blocker in
 * `SettingsLayout` only sees navigations). Which tabs exist is `organizationTabs(session)`, and
 * the same answer drives the links, the bare address and a forbidden tab's redirect — but only
 * from a CONFIRMED session: while it is loading, or its read failed, the page says so and never
 * redirects, because an unknown role is not a member's.
 *
 * `PUT /api/env/org` is an admin route (a member gets a tested 403, server/test/routes.env.test.ts),
 * so a member reads the Variables rows with no write control beside the sentence naming who manages them.
 */
export function SettingsOrganizationPage() {
    const page = useSettingsPage();
    const { session, sessionLoading, sessionError } = page;
    return (
        <>
            <PageHeader title="Organization" />
            {session ? (
                <>
                    <nav className="tabs" aria-label="Organization">
                        {organizationTabs(session).map((tab) => (
                            <NavLink key={tab.path} to={tab.path}>
                                {tab.label}
                            </NavLink>
                        ))}
                    </nav>
                    {/* An Outlet's context shadows the parent's: re-publish the settings page's own. */}
                    <Outlet context={page} />
                </>
            ) : sessionError ? (
                <StateNote state="error">{sessionError}</StateNote>
            ) : sessionLoading ? (
                <Skeleton shape="rows" label="Loading the organization…" />
            ) : (
                <StateNote state="error">Could not confirm your session.</StateNote>
            )}
        </>
    );
}

/** The first tab the session may use: where the bare address and a forbidden tab land. */
function FirstTab() {
    const { session } = useSettingsPage();
    const [first] = session ? organizationTabs(session) : [];
    return <Navigate to={`/settings/organization/${first?.path ?? 'notifications'}`} replace />;
}

/** One tab's panel, or the first allowed tab when this session may not use it. */
function Tab({ tab, children }: { tab: OrganizationTab['path']; children: ReactNode }) {
    const { session } = useSettingsPage();
    if (session && !organizationTabs(session).some((allowed) => allowed.path === tab)) return <FirstTab />;
    return <>{children}</>;
}

function MembersTab() {
    const { session } = useSettingsPage();
    return (
        <Tab tab="members">
            <MembersSection session={session} />
        </Tab>
    );
}

function NotificationsTab() {
    const { session } = useSettingsPage();
    return (
        <Tab tab="notifications">
            <NotificationSubscriptionsSection session={session} scope="org" />
        </Tab>
    );
}

function VariablesTab() {
    const { env, session } = useSettingsPage();
    return (
        <Tab tab="variables">
            {env.error ? <StateNote state="error">{env.error}</StateNote> : null}
            {/*
                The editor mounts only on DATA, not merely when the request settles: its draft is
                seeded from the stored rows once per mount, so opening it early would freeze
                empty rows over whatever is stored — after a failed read an enabled editor would
                be one save away from wiping the scope. The error line above is the read-only
                posture; a retry is the page's next full render.
            */}
            {env.loading && !env.data ? (
                <Skeleton shape="rows" label="Loading environment…" />
            ) : env.data ? (
                <EnvVarsSection
                    title="Organization variables"
                    hideTitle
                    vars={env.data.org}
                    onSave={env.saveOrg}
                    draftId="org"
                    draftLabel="Organization variables"
                    readOnly={session?.role !== ADMIN_ROLE}
                />
            ) : null}
            <DelegationSection session={session} />
        </Tab>
    );
}

function AuditLogTab() {
    const { session } = useSettingsPage();
    return (
        <Tab tab="audit-log">
            <AuditLogSection session={session} />
            {/* How long finished tasks are kept (docs/retention.md): under the log, so only an admin reads it here;
                a finished task still shows its own deletion date. */}
            <RetentionSection />
        </Tab>
    );
}

/** `/settings/organization` and its four tabs, mounted by `App.tsx` under the settings layout. */
export const organizationRoutes = (
    <Route path="organization" element={<SettingsOrganizationPage />}>
        <Route index element={<FirstTab />} />
        <Route path="members" element={<MembersTab />} />
        <Route path="notifications" element={<NotificationsTab />} />
        <Route path="variables" element={<VariablesTab />} />
        <Route path="audit-log" element={<AuditLogTab />} />
    </Route>
);
