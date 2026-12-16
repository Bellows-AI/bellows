import { describe, expect, it } from 'vitest';
import { parseClaim } from '../src/board/board-claim.js';
import { loadDriverConfig } from '../src/config.js';

const WIRE = {
    id: 'job-1',
    command: 'echo hi',
    attempts: 1,
    claimSeq: 1,
    leaseToken: 'token-1',
    ingestToken: 'ingest-1',
    leaseExpiresAt: '2026-08-21T12:05:00.000Z',
};

const malformedOf = (raw: unknown) => {
    const parsed = parseClaim(raw);
    return 'malformed' in parsed ? parsed.malformed : null;
};

describe('the gateway pair: claim and config', () => {
    it('keeps the gateway token the board issued, and refuses one that is not a string', () => {
        const kept = parseClaim({ ...WIRE, gatewayToken: 'gwt_x' });
        expect('claim' in kept && kept.claim.gatewayToken).toBe('gwt_x');
        expect(malformedOf({ ...WIRE, gatewayToken: 5 })).toEqual(['gatewayToken']);
        const bare = parseClaim(WIRE);
        expect('claim' in bare && bare.claim.gatewayToken).toBeUndefined();
    });

    it('reads GATEWAY_URL as an optional http(s) URL', () => {
        expect(loadDriverConfig({}).gatewayUrl).toBeNull();
        expect(loadDriverConfig({ GATEWAY_URL: ' http://gateway:8081/ ' }).gatewayUrl).toBe('http://gateway:8081');
        expect(() => loadDriverConfig({ GATEWAY_URL: 'gateway:8081' })).toThrow('GATEWAY_URL must be an http(s) URL');
    });
});
