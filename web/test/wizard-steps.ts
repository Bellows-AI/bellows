import { fireEvent, screen, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** Presses the provider wizard's Next, inside `scope` (a dialog) or the page. */
export async function next(user: UserEvent, scope: HTMLElement = document.body) {
    await user.click(within(scope).getByRole('button', { name: 'Next' }));
}

/** Presses Next right away, for tests that drive fields with fireEvent. */
export const pressNext = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));

/** The provider wizard's current step, as its list item reads (number, then label). */
export const currentStep = () =>
    within(screen.getByRole('list', { name: 'Provider setup steps' }))
        .getAllByRole('listitem')
        .find((li) => li.getAttribute('aria-current') === 'step')?.textContent ?? '';
