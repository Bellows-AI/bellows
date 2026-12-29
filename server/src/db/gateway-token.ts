import { createHash, createHmac } from 'node:crypto';
import { type AgentAccess, isAgentAccess } from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';

/** The gateway token's fixed prefix: a scanner, a log scrubber and the canary recognise an access value by it. */
export const GATEWAY_TOKEN_PREFIX = 'gwt_';
/** What a read-only run's token opens with: the release before it matches no such token, so its gateway refuses it. */
const READ_ONLY_TOKEN_PREFIX = `${GATEWAY_TOKEN_PREFIX}ro_`;
/** The prefix + 43 base64url characters (a sha-256 HMAC). */
export const GATEWAY_TOKEN_PATTERN = /^gwt_(?:ro_)?[A-Za-z0-9_-]{43}$/;

export interface GatewayClaimRef {
    orgId: string;
    jobId: string;
    claimSeq: number | string;
}

/**
 * The token of one claim: an HMAC keyed by the claim's lease token. A claim asked for again (same lease) derives
 * the same token, so nothing but the hash is stored; a takeover rotates the lease and the claim sequence, so it
 * derives a new one.
 */
export const deriveGatewayToken = (
    leaseToken: string,
    { orgId, jobId, claimSeq }: GatewayClaimRef,
    access: AgentAccess = 'write'
): string =>
    `${access === 'read' ? READ_ONLY_TOKEN_PREFIX : GATEWAY_TOKEN_PREFIX}${createHmac('sha256', leaseToken).update(`gateway:${orgId}:${jobId}:${claimSeq}`).digest('base64url')}`;

/** Lowercase hex sha-256: the only form of a gateway token the database holds. */
export const hashGatewayToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/**
 * Derives and records the token of the claim just taken, in the claim's own transaction. It reads the post-claim job
 * row (one statement shape serves a task claim and a review lease alike), derives the token from the row's lease
 * token, and stores only the hash. A claim asked for again derives the same token, so the upsert writes the same
 * hash. Returns the token.
 */
export async function mintGatewayToken(tx: TransactionSql, orgId: string, jobId: string): Promise<string> {
    const [row] = await tx<
        { lease_token: string | null; root_job_id: string; claim_seq: string; access: string | null }[]
    >`
        select j.lease_token, j.root_job_id, j.claim_seq, root.access
        from job j join job root on root.org_id = j.org_id and root.id = j.root_job_id
        where j.org_id = ${orgId} and j.id = ${jobId}
    `;
    if (!row || !row.lease_token) throw new Error('minting the gateway token found no leased job row');
    if (!isAgentAccess(row.access))
        throw new Error('minting the gateway token could not read the access of the thread');
    const token = deriveGatewayToken(row.lease_token, { orgId, jobId, claimSeq: row.claim_seq }, row.access);
    await tx`
        insert into gateway_token (org_id, job_id, root_job_id, claim_seq, token_hash)
        values (${orgId}, ${jobId}, ${row.root_job_id}, ${row.claim_seq}, ${hashGatewayToken(token)})
        on conflict (org_id, job_id, claim_seq) do update set token_hash = excluded.token_hash
    `;
    return token;
}
