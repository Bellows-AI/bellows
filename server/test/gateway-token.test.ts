import { describe, expect, it } from 'vitest';
import { GATEWAY_TOKEN_PATTERN, deriveGatewayToken, hashGatewayToken } from '../src/db/gateway-token.js';

/** The shape the release before read-only runs accepts, written out: its pods run beside this one in a rollout. */
const PREVIOUS_PATTERN = /^gwt_[A-Za-z0-9_-]{43}$/;

const LEASE = '00000000-0000-4000-8000-000000000001';
const REF = { orgId: 'org-a', jobId: '11111111-1111-4111-8111-111111111111' };

describe('gateway token', () => {
    it('derives a gwt_ token from the lease token and claim, and hashes it with sha-256', () => {
        const first = deriveGatewayToken(LEASE, { ...REF, claimSeq: 3 });
        expect(first).toBe('gwt_d0kee0-GsOsGMx-oo2lvr7UIPuq4eXxnu9TYp81iPEs');
        expect(deriveGatewayToken(LEASE, { ...REF, claimSeq: 3 })).toBe(first);
        expect(first).toHaveLength(47);
        expect(first).toMatch(GATEWAY_TOKEN_PATTERN);
        expect(deriveGatewayToken(LEASE, { ...REF, claimSeq: 4 })).toBe(
            'gwt_105K-0ldPLlepAqZiFktrjUlPaxm1kPkFHb_E8kWGDM'
        );
        expect(hashGatewayToken(first)).toBe('f8412e7d9c1df699b8ab597cd73498dfdde992dac58de36ea510dbc278ca472f');
    });

    it('derives a read-only token the previous release does not match', () => {
        const ref = { ...REF, claimSeq: 3 };
        const token = deriveGatewayToken(LEASE, ref, 'read');
        expect(token).toBe(`gwt_ro_${deriveGatewayToken(LEASE, ref).slice('gwt_'.length)}`);
        expect(token).toMatch(GATEWAY_TOKEN_PATTERN);
        expect(token).not.toMatch(PREVIOUS_PATTERN);
        expect(deriveGatewayToken(LEASE, ref, 'write')).toMatch(PREVIOUS_PATTERN);
        for (const near of ['gwt_ro_short', `gwt_rw_${'A'.repeat(43)}`, `${token}A`]) {
            expect([near, GATEWAY_TOKEN_PATTERN.test(near)]).toEqual([near, false]);
        }
    });
});
