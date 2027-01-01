import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TaskActivity } from '../src/panels/TaskActivity.js';
import { job } from './tasks-fixtures.js';
import './dom.js';

const ids = [
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
];

const runs = (outputs: Array<string | null>) =>
    outputs.map((output, index) => job({ id: ids[index]!, output, status: 'succeeded' }));

describe('RawOutputDialog', () => {
    it('shows the output of every run that has any', async () => {
        const user = userEvent.setup();
        render(<TaskActivity jobs={runs(['first log', null, 'third log'])} activity={{}} />);
        await user.click(screen.getByRole('button', { name: 'Raw output', hidden: true }));
        const dialog = await screen.findByRole('dialog', { name: 'Raw output' });
        expect(within(dialog).getByRole('region', { name: 'Raw output of run 1' }).textContent).toContain('first log');
        expect(within(dialog).getByRole('region', { name: 'Raw output of run 3' }).textContent).toContain('third log');
        expect(within(dialog).queryByRole('region', { name: 'Raw output of run 2' })).toBeNull();
        await user.click(within(dialog).getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Raw output' })).toBeNull());
    });

    it('offers no button when no run has output', () => {
        render(<TaskActivity jobs={runs([null, null])} activity={{}} />);
        expect(screen.queryByRole('button', { name: 'Raw output', hidden: true })).toBeNull();
    });
});
