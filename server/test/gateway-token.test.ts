import { describe, expect, it } from 'vitest';
import { GATEWAY_TOKEN_PATTERN, deriveGatewayToken, hashGatewayToken } from '../src/db/gateway-token.js';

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
});
