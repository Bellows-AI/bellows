import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsAgentsPage } from '../src/pages/SettingsAgentsPage.js';
import { SettingsProvidersPage } from '../src/pages/SettingsProvidersPage.js';
import { SettingsRepositoriesPage } from '../src/pages/SettingsRepositoriesPage.js';
import { SettingsSkillsPage } from '../src/pages/SettingsSkillsPage.js';
import { SettingsWorkspacePage } from '../src/pages/SettingsWorkspacePage.js';
import { inSettings, inShell, renderPage, stubFetch } from './dom.js';
import { boardHandler, orgExecutor, providerConnection, settingsBoard } from './settings-board.js';

/**
 * The copy guard of the settings pages: under the title at most one sentence, and no section description
 * (a paragraph right under a panel heading). A page that needs more says it in `site/`.
 */

const PAGES = [
    ['skills', <SettingsSkillsPage />],
    ['providers', <SettingsProvidersPage />],
    ['agents', <SettingsAgentsPage />],
    ['repos', <SettingsRepositoriesPage />],
    ['workspace', <SettingsWorkspacePage />],
] as const;

const SENTENCE_END = /[.!?](\s|$)/g;

describe('settings page copy', () => {
    afterEach(cleanup);

    it.each(PAGES)('%s: at most one sentence under the title and no panel description', async (path, element) => {
        const exec = orgExecutor('Claude Code · Sonnet');
        stubFetch(
            boardHandler(
                settingsBoard({
                    role: ADMIN_ROLE,
                    providerConnections: [providerConnection('Anthropic')],
                    orgExecutors: [exec],
                    orgDefaultId: exec.id,
                })
            )
        );
        renderPage(`/settings/${path}`, [inShell(inSettings({ path, element }))]);

        await screen.findByRole('heading', { level: 1 });
        // Let the page's own reads settle so their sections render too.
        await new Promise((resolve) => setTimeout(resolve, 50));
        const description = document.querySelector('.page-header-description');
        const sentences = (description?.textContent ?? '').match(SENTENCE_END)?.length ?? 0;
        expect(sentences).toBeLessThanOrEqual(1);
        expect(document.querySelector('.panel-head + p.muted:not([role])')).toBeNull();
    });
});
