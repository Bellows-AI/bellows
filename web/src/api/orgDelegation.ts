import { request } from './request.js';

/** `GET`/`PUT /api/org/delegation` (server/src/routes/org-delegation.ts): whether repository-free tasks may start other tasks. */
export interface OrgDelegation {
    enabled: boolean;
}

const isOrgDelegation = (body: unknown): body is OrgDelegation =>
    typeof body === 'object' && body !== null && typeof (body as OrgDelegation).enabled === 'boolean';

export type OrgDelegationResult =
    | { ok: true; enabled: boolean }
    | { ok: false; error: string; status?: number; aborted?: true; unauthenticated?: true };

async function answered(
    path: string,
    verb: string,
    init: { method?: 'PUT'; body?: unknown; signal?: AbortSignal }
): Promise<OrgDelegationResult> {
    const result = await request<OrgDelegation>(path, { verb, guard: isOrgDelegation, ...init });
    if (result.ok) return { ok: true, enabled: result.value.enabled };
    return {
        ok: false,
        error: result.error,
        ...(result.status === undefined ? {} : { status: result.status }),
        ...(result.aborted ? { aborted: true as const } : {}),
        ...(result.unauthenticated ? { unauthenticated: true as const } : {}),
    };
}

export const readOrgDelegation = (signal?: AbortSignal): Promise<OrgDelegationResult> =>
    answered('/api/org/delegation', 'Could not read the delegation setting', signal ? { signal } : {});

export const writeOrgDelegation = (enabled: boolean): Promise<OrgDelegationResult> =>
    answered('/api/org/delegation', 'Could not change the delegation setting', { method: 'PUT', body: { enabled } });
