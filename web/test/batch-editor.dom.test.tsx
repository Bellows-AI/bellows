import type { BatchPlan } from '@factory-ai/core/batch';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { blankPlan } from '../src/batch-model.js';
import { BatchEditor } from '../src/panels/BatchEditor.js';
import { renderAt, stubFetch } from './dom.js';

const page = (names: string[]) => ({
    repos: names.map((full) => {
        const [owner, name] = full.split('/') as [string, string];
        return { owner, name, private: false, defaultBranch: 'main', pushedAt: null };
    }),
    cursor: null,
    total: 2,
    matched: names.length,
    installation: null,
    meta: { fetchedAt: null, error: null },
});

function Harness() {
    const [plan, setPlan] = useState<BatchPlan>(blankPlan(''));
    return <BatchEditor plan={plan} onChange={setPlan} issues={[]} disabled={false} />;
}

describe('the batch editor', () => {
    it('suggests repositories from a server search of the typed text', async () => {
        const calls = stubFetch(({ url }) => {
            if (url === '/api/repos?q=wid') return page(['acme/widgets']);
            if (url.split('?')[0] === '/api/repos') return page(['acme/web', 'acme/widgets']);
        });
        const user = userEvent.setup();
        const { container } = renderAt(<Harness />);
        await user.type(screen.getByLabelText('Repository (main)'), 'wid');
        await waitFor(() =>
            expect([...container.querySelectorAll('datalist option')].map((o) => o.getAttribute('value'))).toEqual([
                'acme/widgets',
            ])
        );
        expect(calls.some((call) => call.url === '/api/repos?q=wid')).toBe(true);
    });

    it('names a failed repository search with Retry, keeps the field usable, and Retry asks again', async () => {
        let healthy = false;
        const calls = stubFetch(({ url }) => {
            if (url === '/api/repos?q=wid')
                return healthy ? page(['acme/widgets']) : { status: 503, body: { error: 'Down' } };
            if (url.split('?')[0] === '/api/repos') return page(['acme/web', 'acme/widgets']);
        });
        const user = userEvent.setup();
        const { container } = renderAt(<Harness />);
        const field = screen.getByLabelText('Repository (main)') as HTMLInputElement;
        await user.type(field, 'wid');
        const note = await screen.findByRole('alert');
        expect(note.textContent).toMatch(/^Repositories could not be searched: /);
        expect(container.querySelectorAll('datalist option')).toHaveLength(0);
        expect(field.value).toBe('wid');
        const asked = () => calls.filter((call) => call.url === '/api/repos?q=wid').length;
        const before = asked();
        healthy = true;
        await user.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(asked()).toBeGreaterThan(before));
        await waitFor(() => expect(container.querySelectorAll('datalist option')).toHaveLength(1));
        expect(screen.queryByRole('alert')).toBeNull();
    });
});
