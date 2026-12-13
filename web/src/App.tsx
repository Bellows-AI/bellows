import { createRoutesFromElements, Navigate, Outlet, Route } from 'react-router-dom';
import type { RouteObject } from 'react-router-dom';
import { AppShell } from './components/AppShell.js';
import { BatchesGate } from './components/BatchesGate.js';
import { AccountPage } from './pages/AccountPage.js';
import { BatchDetailPage } from './pages/BatchDetailPage.js';
import { BatchesPage } from './pages/BatchesPage.js';
import { BatchNewPage } from './pages/BatchNewPage.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { UPLOAD_PAGE_ROUTE } from './upload-route.js';
import { AttachmentUploadPage } from './pages/AttachmentUploadPage.js';
import { OAuthConsentPage } from './pages/OAuthConsentPage.js';
import { OnboardingProviderPage } from './pages/OnboardingProviderPage.js';
import { OnboardingPage } from './pages/OnboardingPage.js';
import { OnboardingReadyPage } from './pages/OnboardingReadyPage.js';
import { OnboardingToolsPage } from './pages/OnboardingToolsPage.js';
import { SetupRedirect } from './onboarding/SetupRedirect.js';
import { SettingsAgentPage } from './pages/SettingsAgentPage.js';
import { SettingsAgentsPage } from './pages/SettingsAgentsPage.js';
import { SettingsAgentTabPage } from './pages/SettingsAgentTabPage.js';
import { SettingsSkillsPage } from './pages/SettingsSkillsPage.js';
import { SettingsIntegrationsCatalogPage } from './pages/SettingsIntegrationsCatalogPage.js';
import { SettingsIntegrationDetailPage } from './pages/SettingsIntegrationDetailPage.js';
import { SettingsIntegrationsPage } from './pages/SettingsIntegrationsPage.js';
import { SettingsLayout } from './pages/SettingsLayout.js';
import { SettingsOrganizationPage } from './pages/SettingsOrganizationPage.js';
import { SettingsOverviewPage } from './pages/SettingsOverviewPage.js';
import { SettingsProvidersPage } from './pages/SettingsProvidersPage.js';
import { SettingsRepositoriesPage } from './pages/SettingsRepositoriesPage.js';
import { SettingsWorkspacePage } from './pages/SettingsWorkspacePage.js';
import { TaskComposerPage } from './pages/TaskComposerPage.js';
import { TaskDetailPage } from './pages/TaskDetailPage.js';
import { TaskInboxPage } from './pages/TaskInboxPage.js';
import { TasksLayout } from './pages/TasksLayout.js';

/**
 * The route table, and nothing else.
 *
 * `AppShell` is a layout route rather than a component each page renders, which is what lets one
 * `/api/stats` poll serve both pages: it lives above the `<Outlet/>` and survives navigation
 * between them.
 *
 * Two areas nest the same way, each layout owning the polls its pages share: `TasksLayout` owns
 * the workspace poll for `/tasks` and its children — the inbox, the composer, a task's detail —
 * and `SettingsLayout` owns the workspace and environment polls for `/settings/*`. Each index
 * route is its area's default pane: the inbox for tasks, the configuration overview for settings.
 *
 * Deep links work with no server change — `server/src/app.ts` already serves index.html for any
 * non-`/api/` 404, and `requirementFor()` treats every path outside `/api/` as open, so
 * `GET /settings/workspace` is 200 HTML with no cookie. Both are pinned by tests rather than
 * assumed.
 *
 * The table is route OBJECTS rather than a `<Routes>` tree because the router is a data router
 * (issue 182): `useBlocker`, which backs the settings area's unsaved-change guard, refuses to run
 * outside one. `main.tsx` mounts these under the gate; `App` is the outlet they render through.
 */
export const appRoutes: RouteObject[] = createRoutesFromElements(
    <>
        {/* The sign-in selection screen (issue 125). Outside the shell: its caller holds no session
            yet — the pending cookie, not a session cookie, is what the page stands on — so the
            sidenav and the stats poll have nothing to stand on either. */}
        <Route path="onboarding" element={<OnboardingPage />} />
        {/* The setup steps after sign-in: signed in (the gate holds them), outside the
            shell like the selection screen they continue. */}
        <Route path="onboarding/provider" element={<OnboardingProviderPage />} />
        <Route path="onboarding/tools" element={<OnboardingToolsPage />} />
        <Route path="onboarding/ready" element={<OnboardingReadyPage />} />
        {/* The MCP consent screen: signed-in only (the gate holds it), and outside the shell,
            which would start polls for a page that exists to answer one question. */}
        <Route path="oauth/consent" element={<OAuthConsentPage />} />
        {/* The MCP attachment handoff: signed out is fine, the single-use link in the fragment is
            the credential (LoginGate steps past it), and like the consent screen it sits outside the shell. */}
        <Route path={UPLOAD_PAGE_ROUTE.slice(1)} element={<AttachmentUploadPage />} />
        {/* An unfinished member's app routes go to the first open setup step; only the
            shell is wrapped, so nothing above this line is ever redirected. */}
        <Route
            element={
                <SetupRedirect>
                    <AppShell />
                </SetupRedirect>
            }
        >
            <Route index element={<DashboardPage />} />
            {/* The organization's settings tree (issues 150 and 180): one sidenav item — an
                overview index, then four sections. */}
            <Route path="settings" element={<SettingsLayout />}>
                <Route index element={<SettingsOverviewPage />} />
                <Route path="organization" element={<SettingsOrganizationPage />} />
                <Route path="workspace" element={<SettingsWorkspacePage />} />
                <Route path="providers" element={<SettingsProvidersPage />} />
                <Route path="integrations">
                    <Route index element={<SettingsIntegrationsPage />} />
                    <Route path="available" element={<SettingsIntegrationsCatalogPage />} />
                    <Route path=":provider/:connectionId" element={<SettingsIntegrationDetailPage />} />
                </Route>
                <Route path="repos" element={<SettingsRepositoriesPage />} />
                <Route path="skills" element={<SettingsSkillsPage />} />
                <Route path="agents" element={<SettingsAgentsPage />} />
                <Route path="agents/new" element={<SettingsAgentPage />} />
                <Route path="agents/:id" element={<SettingsAgentPage />} />
                <Route path="agents/:id/:tab" element={<SettingsAgentTabPage />} />
                {/* Workflows are dormant: no route, no nav entry, no composer selector. The API,
                    the engine and SettingsWorkflowsPage stay for when they come back. */}
            </Route>
            <Route path="tasks" element={<TasksLayout />}>
                {/* The inbox is the index (issue 158); the composer is its own address below it —
                    `new` MUST come before `:id`, or the router would hand the word "new" to
                    the detail page. */}
                <Route index element={<TaskInboxPage />} />
                <Route path="new" element={<TaskComposerPage />} />
                <Route path=":id" element={<TaskDetailPage />} />
            </Route>
            {/* Batches (docs/batches.md): the list, a blank draft, and one batch — a draft opens its
                editor, a started batch its monitor. `new` precedes `:id` for the reason tasks' does. Behind
                the deployment flag: off, `BatchesGate` redirects to the dashboard. */}
            <Route path="batches" element={<BatchesGate />}>
                <Route index element={<BatchesPage />} />
                <Route path="new" element={<BatchNewPage />} />
                <Route path=":id" element={<BatchDetailPage />} />
            </Route>
            {/* The member's own account. Reached from the app bar's user menu, not the sidenav:
                it is personal, not a section of the dashboard — `/settings/*` is the
                organization's tree, so the personal page lives beside it at `/account`. */}
            <Route path="account" element={<AccountPage />} />
            {/* A mistyped path lands on the dashboard rather than on nothing. `replace` so the
                back button does not walk back into the 404. */}
            <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
    </>
);

/** Renders the route table mounted in main.tsx — the gate's child, nothing more. */
export function App() {
    return <Outlet />;
}
