import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetAll } from '../src/api/remembered.js';
import { useStats } from '../src/api/useStats.js';

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const figures = { telemetry: { totals: {} }, meta: { stale: false } };

afterEach(() => {
    cleanup();
    forgetAll();
    vi.unstubAllGlobals();
});

describe('useStats reading', () => {
    it('follows the running request: false after a failure, true again on the next range while the old error is held', async () => {
        let finishThird: (response: Response) => void = () => undefined;
        const fetchMock = vi
            .fn()
            .mockImplementationOnce(async () => reply(200, figures))
            .mockImplementationOnce(async () => reply(503, { error: 'down' }))
            .mockImplementationOnce(() => new Promise<Response>((resolve) => (finishThird = resolve)));
        vi.stubGlobal('fetch', fetchMock);
        const { result, rerender } = renderHook(({ query }) => useStats(query, false), {
            initialProps: { query: 'range=week' },
        });
        await waitFor(() => expect(result.current.data).not.toBeNull());
        expect(result.current.reading).toBe(false);

        rerender({ query: 'range=month' });
        await waitFor(() => expect(result.current.error).toBe('down'));
        expect(result.current.reading).toBe(false);

        rerender({ query: 'range=all' });
        await waitFor(() => expect(result.current.reading).toBe(true));
        expect(result.current.error).toBe('down');

        await act(async () => {
            finishThird(reply(200, figures));
        });
        await waitFor(() => expect(result.current.reading).toBe(false));
        expect(result.current.error).toBeNull();
    });
});
