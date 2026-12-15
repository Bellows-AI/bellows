import { createHash, createHmac } from 'node:crypto';

/** The gateway token's fixed prefix: a scanner, a log scrubber and the canary recognise an access value by it. */
export const GATEWAY_TOKEN_PREFIX = 'gwt_';
/** `gwt_` + 43 base64url characters (a sha-256 HMAC). */
export const GATEWAY_TOKEN_PATTERN = /^gwt_[A-Za-z0-9_-]{43}$/;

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
export const deriveGatewayToken = (leaseToken: string, { orgId, jobId, claimSeq }: GatewayClaimRef): string =>
    `${GATEWAY_TOKEN_PREFIX}${createHmac('sha256', leaseToken).update(`gateway:${orgId}:${jobId}:${claimSeq}`).digest('base64url')}`;

/** Lowercase hex sha-256: the only form of a gateway token the database holds. */
export const hashGatewayToken = (token: string): string => createHash('sha256').update(token).digest('hex');
