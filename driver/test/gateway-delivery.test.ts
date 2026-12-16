import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { parseClaim } from '../src/board/board-claim.js';
import { claimEnv, RESERVED_ENV_NAMES } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { SUPERVISOR_CREDENTIAL_NAMES, SUPERVISOR_ENV } from '../src/supervisor-contract.js';
import { bindingBody, supervisorControlNames } from '../src/supervisor/supervisor-plan.js';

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

describe('the gateway pair: supervisor env and binding', () => {
    it('carries the gateway pair to the supervisor alone and reserves both names', () => {
        const job = {
            ...WIRE,
            env: { [SUPERVISOR_ENV.gatewayToken]: 'spoof' },
            supervisorEnv: {
                [SUPERVISOR_ENV.controlUrl]: 'http://driver:1/',
                [SUPERVISOR_ENV.controlToken]: 'tok',
                [SUPERVISOR_ENV.agentToken]: 'tok-agent',
                [SUPERVISOR_ENV.exportToken]: 'tok-export',
                [SUPERVISOR_ENV.gatewayToken]: 'gwt_tok',
                [SUPERVISOR_ENV.gatewayUrl]: 'http://gateway:8081',
            },
        } as unknown as BoardJob;
        expect(supervisorControlNames(job)).toEqual(
            expect.arrayContaining([SUPERVISOR_ENV.gatewayToken, SUPERVISOR_ENV.gatewayUrl])
        );
        expect(SUPERVISOR_CREDENTIAL_NAMES).toContain('SUPERVISOR_GATEWAY_TOKEN');
        expect(RESERVED_ENV_NAMES).toEqual(
            expect.arrayContaining(['SUPERVISOR_GATEWAY_TOKEN', 'SUPERVISOR_GATEWAY_URL'])
        );
        expect(Object.keys(claimEnv(job))).not.toContain('SUPERVISOR_GATEWAY_TOKEN');
        expect(Object.keys(claimEnv(job))).not.toContain('SUPERVISOR_GATEWAY_URL');
    });

    it('serializes the gateway pair into the holder binding only when present, and refuses a malformed one', () => {
        const BINDING = {
            claimSeq: 3,
            url: 'http://driver:1/',
            token: 'tok',
            agentToken: 'tok-agent',
            exportToken: 'tok-export',
            leaseToken: 'lease',
        };
        const pair = { gatewayToken: 'gwt_tok', gatewayUrl: 'http://gateway:8081' };
        expect(JSON.parse(bindingBody(BINDING))).toEqual(BINDING);
        expect(JSON.parse(bindingBody({ ...BINDING, ...pair }))).toEqual({ ...BINDING, ...pair });
        const noToken = 'the holder binding has no valid gateway token';
        const noUrl = 'the holder binding has no valid gateway url';
        expect(() => bindingBody({ ...BINDING, ...pair, gatewayToken: 'two words' })).toThrow(noToken);
        expect(() => bindingBody({ ...BINDING, ...pair, gatewayToken: '' })).toThrow(noToken);
        expect(() => bindingBody({ ...BINDING, gatewayUrl: pair.gatewayUrl })).toThrow(noToken);
        expect(() => bindingBody({ ...BINDING, gatewayToken: pair.gatewayToken })).toThrow(noUrl);
        expect(() => bindingBody({ ...BINDING, ...pair, gatewayUrl: 'ftp://gateway' })).toThrow(noUrl);
    });
});
