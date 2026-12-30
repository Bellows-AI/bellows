import { useEffect, useState } from 'react';
import { request } from './request.js';

/** What an archive takes along (`GET /api/jobs/:id/archive-preview`), counted before it is made. */
export interface ArchivePreview {
    /** The tasks below it, at any depth, that are not archived yet. */
    below: number;
    /** How many of them have an unfinished run, which the archive stops. */
    running: number;
}

/** `loading` while the count is read, `unknown` when it could not be: the archive stays available in every state. */
export type ArchivePreviewState = 'loading' | 'unknown' | ArchivePreview;

const isPreview = (body: unknown): body is ArchivePreview => {
    const { below, running } = (body ?? {}) as Partial<Record<keyof ArchivePreview, unknown>>;
    return Number.isInteger(below) && Number.isInteger(running);
};

/**
 * The count the archive dialog says before the person confirms, read each time the dialog opens for the task. A read
 * that failed, or answered something that is not a count, is `unknown`, never zero.
 */
export function useArchivePreview(taskId: string | null, open: boolean): ArchivePreviewState {
    const [state, setState] = useState<ArchivePreviewState>('loading');
    useEffect(() => {
        const own = new AbortController();
        if (open && taskId !== null) {
            setState('loading');
            void request<ArchivePreview>(`/api/jobs/${taskId}/archive-preview`, {
                signal: own.signal,
                guard: isPreview,
                verb: 'Could not count the tasks below',
            }).then((result) => {
                if (own.signal.aborted) return;
                setState(result.ok ? { below: result.value.below, running: result.value.running } : 'unknown');
            });
        }
        return () => own.abort();
    }, [taskId, open]);
    return state;
}
