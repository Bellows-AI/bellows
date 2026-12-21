import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../src/error-codes.js';

const SRC = new URL('../src/', import.meta.url);
const DOMAIN_DIR = new URL('error-codes/', SRC);
/** Frozen at the split: never edited for a new code, so adding a code touches only its domain file. */
const SNAPSHOT: Record<string, string> = JSON.parse(
    readFileSync(new URL('./fixtures/error-codes.json', import.meta.url), 'utf8')
);

/** Codes the SPA or a runner branches on are wire contracts, pinned here beside the routes' payload suites. */
describe('ERROR_CODES', () => {
    it('carries the replay source refusals the replay route and CLI branch on', () => {
        expect(ERROR_CODES.REPLAY_SOURCE_INVALID).toBe('REPLAY_SOURCE_INVALID');
        expect(ERROR_CODES.REPLAY_SOURCE_UNAVAILABLE).toBe('REPLAY_SOURCE_UNAVAILABLE');
        expect(ERROR_CODES.RESULT_BUNDLE_UNAVAILABLE).toBe('RESULT_BUNDLE_UNAVAILABLE');
    });

    it('carries the batch launch check’s unknown-executor refusal', () => {
        expect(ERROR_CODES.UNKNOWN_EXECUTOR).toBe('UNKNOWN_EXECUTOR');
    });

    it('carries the runner credential endpoint’s no-App refusal, which the runner helper reads', () => {
        expect(ERROR_CODES.GITHUB_UNAVAILABLE).toBe('GITHUB_UNAVAILABLE');
    });

    it('carries the broker’s typed missing-connection answer, which the runner helper reads', () => {
        expect(ERROR_CODES.INTEGRATION_REQUIRED).toBe('INTEGRATION_REQUIRED');
    });

    it('carries the reused operation key refusal the runner helper branches on', () => {
        expect(ERROR_CODES.OPERATION_KEY_REUSED).toBe('OPERATION_KEY_REUSED');
        expect(ERROR_CODES.OPERATION_CONFLICT).toBe('OPERATION_CONFLICT');
    });

    it('carries the unconfigured-provider refusal the connect button branches on', () => {
        expect(ERROR_CODES.INTEGRATION_NOT_CONFIGURED).toBe('INTEGRATION_NOT_CONFIGURED');
    });

    it('carries the subscription refusals the settings UI will branch on', () => {
        expect(ERROR_CODES.UNKNOWN_CONNECTOR).toBe('UNKNOWN_CONNECTOR');
        expect(ERROR_CODES.BAD_CONNECTOR_CONFIG).toBe('BAD_CONNECTOR_CONFIG');
    });

    it('carries the lease-pending answer the runner helpers retry on', () => {
        expect(ERROR_CODES.LEASE_PENDING).toBe('LEASE_PENDING');
    });

    it('carries the runner-class refusal the executor dialog branches on', () => {
        expect(ERROR_CODES.BAD_RUNNER_CLASS).toBe('BAD_RUNNER_CLASS');
    });

    it('carries the disabled-batches answer the web and CLI branch on', () => {
        expect(ERROR_CODES.BATCHES_DISABLED).toBe('BATCHES_DISABLED');
    });

    it('carries the replay cap refusal the replay route answers with', () => {
        expect(ERROR_CODES.REPLAY_LIMIT).toBe('REPLAY_LIMIT');
    });
});

describe('ERROR_CODES composition', () => {
    const domainFiles = () => readdirSync(DOMAIN_DIR).filter((f) => f.endsWith('.ts'));

    it('the shared set is composed from core/src/error-codes/<domain>.ts and the composition file declares no code literal', () => {
        expect(domainFiles().length).toBeGreaterThan(1);
        const composition = readFileSync(new URL('error-codes.ts', SRC), 'utf8');
        for (const code of Object.keys(ERROR_CODES)) {
            expect(composition).not.toContain(`'${code}'`);
        }
        for (const file of domainFiles()) {
            expect(composition).toContain(`./error-codes/${file.replace(/\.ts$/, '.js')}`);
        }
    });

    it('keeps every code declared before the split, spelled as it was', () => {
        for (const [key, value] of Object.entries(SNAPSHOT)) {
            expect(ERROR_CODES[key as keyof typeof ERROR_CODES], key).toBe(value);
        }
    });

    it('declares every code once across the domain modules, each keyed by its own spelling', async () => {
        const seen = new Map<string, string>();
        for (const file of domainFiles()) {
            const mod = (await import(`../src/error-codes/${file.replace(/\.ts$/, '.js')}`)) as Record<
                string,
                Record<string, string>
            >;
            for (const [key, value] of Object.entries(Object.values(mod)[0] ?? {})) {
                expect(value, `${file}: ${key}`).toBe(key);
                expect(seen.get(key), `${key} declared in ${seen.get(key)} and ${file}`).toBeUndefined();
                seen.set(key, file);
            }
        }
        expect(seen.size).toBe(Object.keys(ERROR_CODES).length);
    });
});
