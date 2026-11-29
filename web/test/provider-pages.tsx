import type { RouteObject } from 'react-router-dom';
import { OnboardingProviderPage } from '../src/pages/OnboardingProviderPage.js';
import { SettingsProvidersPage } from '../src/pages/SettingsProvidersPage.js';
import { inSettings, inShell, renderPage } from './dom.js';

const PROVIDER_ROUTES: RouteObject[] = [
    { path: 'onboarding/provider', element: <OnboardingProviderPage /> },
    // Where the step sends the member next; only the pathname matters.
    { path: 'onboarding/tools', element: <div /> },
    { path: '/', element: <div /> },
    inShell(inSettings({ path: 'providers', element: <SettingsProvidersPage /> })),
];

/** The two pages that connect a provider: the setup step and Settings → Providers and executors, as the app mounts them. */
export const renderProviderPage = (path: string) => renderPage(path, PROVIDER_ROUTES);
