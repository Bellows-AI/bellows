import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ProviderCard, ProviderCards } from '../src/providers/ProviderCards.js';
import { PROVIDER_META, providerChoices } from '../src/providers/providers.js';

/**
 * The provider step's cards: grouped Hosted / Self-hosted with no tag pill, each card's one `card`
 * line, and the search box that appears only from eight providers on.
 */

afterEach(cleanup);

/** The catalog a subscription-allowed org is offered, as the cards take it. */
const catalog = (): ProviderCard[] => providerChoices(true).map((id) => ({ id, ...PROVIDER_META[id] }));

const mount = (extra: ProviderCard[] = []) =>
    render(<ProviderCards ids="t" choices={[...catalog(), ...extra]} value="anthropic" onChange={vi.fn()} />);

const values = (group: HTMLElement) =>
    within(group)
        .getAllByRole('radio')
        .map((radio) => (radio as HTMLInputElement).value);

describe('the provider cards', () => {
    it('groups the providers under Hosted and Self-hosted, with no tag pill', () => {
        mount();
        expect(values(screen.getByRole('group', { name: 'Hosted' }))).toEqual([
            'anthropic',
            'openrouter',
            'openai',
            'subscription',
        ]);
        expect(values(screen.getByRole('group', { name: 'Self-hosted' }))).toEqual(['litellm', 'openai-compatible']);
        expect(document.querySelector('.model-provider-tag')).toBeNull();
        expect(screen.getByText('Claude models, billed by Anthropic.')).toBeTruthy();
    });

    it('offers no search below eight providers', () => {
        mount([{ id: 'extra-a', label: 'Extra Alpha', sub: 'First extra.', card: 'First extra.' }]);
        expect(screen.queryByRole('searchbox', { name: 'Search providers' })).toBeNull();
    });

    it('filters from eight providers on name, line and tag', async () => {
        const user = userEvent.setup();
        mount([
            { id: 'extra-a', label: 'Extra Alpha', sub: 'First extra.', card: 'First extra.' },
            { id: 'extra-b', label: 'Extra Beta', sub: 'Second extra.', card: 'Second extra.', tag: 'self-hosted' },
        ]);
        const box = screen.getByRole('searchbox', { name: 'Search providers' }) as HTMLInputElement;
        await user.type(box, 'beta');
        expect(values(screen.getByRole('group', { name: 'Self-hosted' }))).toEqual(['extra-b']);
        expect(screen.getAllByRole('radio')).toHaveLength(1);
        expect(screen.queryByRole('group', { name: 'Hosted' })).toBeNull();

        await user.clear(box);
        await user.type(box, 'zzz');
        expect(screen.queryByRole('radio')).toBeNull();
        expect(screen.getByText('No provider matches.')).toBeTruthy();
    });
});
