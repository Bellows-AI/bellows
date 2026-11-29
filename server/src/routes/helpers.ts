import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply } from 'fastify';
import type { Repo } from '../config.js';
import { fullName } from '../identifiers.js';
import type { OrgRuntime } from '../orgs.js';

const HTTP_UNAVAILABLE = 503;

/**
 * The shapes every route here repeats.
 *
 * Extracted when `routes/workspace.ts` arrived and copied them out of `routes/jobs/jobs.ts` — at which
 * point the 503 body existed in four places and would have drifted in one of them.
 */

/** A JSON body, or an empty object for anything that is not one. Never throws. */
export const body = (raw: unknown): Record<string, unknown> =>
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

/** A refusal with a machine-readable code. 400 unless the caller says otherwise. */
export const bad = (reply: FastifyReply, code: string, error: string, status = 400) =>
    reply.code(status).send({ error, code });

/** A lapse or a takeover on a task that still runs: not a verdict, so the helper retries with the current pair. */
export const LEASE_PENDING_MESSAGE =
    "This attempt's lease lapsed or moved to a new claim while its task still runs. Retry shortly with the current pair.";

/** The runner credential routes' answer to a pending lease (docs/connections.md): a 503 the helper retries. */
export const leasePending = (reply: FastifyReply) =>
    reply
        .code(HTTP_UNAVAILABLE)
        .header('retry-after', '1')
        .send({ error: LEASE_PENDING_MESSAGE, code: ERROR_CODES.LEASE_PENDING, retryable: true });

/**
 * Every named repo must be one this org tracks (the installation's list, narrowed by the
 * allowlist). A miss while the list read has an error is NOT "unknown": the list could not be
 * confirmed, so the answer is a 503 and never a negative verdict about the repo. The env route
 * applies the identical bargain to the ONE repo a repository-scope write names, so it calls this
 * with a one-element list; `subject` is the only thing that differs between callers.
 */
export async function checkReposVisible(
    repos: OrgRuntime['repos'],
    selection: readonly Repo[],
    { subject }: { subject: string }
): Promise<{ ok: true } | { ok: false; status?: number; code: string; message: string }> {
    // This read's own error, not lastError(): a concurrent read may have cleared it already.
    const read = await repos.detail();
    const available = new Set(read.repos.map(fullName));
    // The list is empty (or lacks the repo) in two very different situations — nothing is tracked,
    // or the source could not be asked — and only the first makes "no repository matches" true.
    const unconfirmed = (error: string): { ok: false; status: number; code: string; message: string } => ({
        ok: false,
        status: HTTP_UNAVAILABLE,
        code: ERROR_CODES.UNAVAILABLE,
        message: `Cannot check ${subject} against the tracked repositories: ${error}`,
    });
    for (const repo of selection) {
        if (available.has(`${repo.owner}/${repo.name}`)) continue;
        if (read.error) return unconfirmed(read.error);
        return {
            ok: false,
            code: ERROR_CODES.UNKNOWN_REPO,
            message: `"${repo.owner}/${repo.name}" is not a repository this board tracks`,
        };
    }
    return { ok: true };
}
