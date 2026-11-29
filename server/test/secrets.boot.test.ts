import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadSecretBackend } from '../src/secrets/secret-backend.js';

const SENTINEL = 'sentinel-not-a-key-value';

/** The refusal `start()` throws for `env` (it reads the backend from `process.env`), or an error saying it booted. */
function refusalFor(env: Record<string, string>): Error {
    try {
        loadSecretBackend(env);
    } catch (e) {
        return e as Error;
    }
    return new Error('booted');
}

/**
 * Boot refuses before it opens a pool or a port; the message names the variable and never its value. The refusals are
 * `loadSecretBackend`'s, asserted on an explicit environment so the ambient one cannot leak in, and the first test pins
 * that `start()` consults it before opening a pool.
 */
describe('boot without secret-store keys', () => {
    it('start() reads the backend from process.env before it opens any pool', () => {
        const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
        const read = main.indexOf('loadSecretBackend(process.env)');
        expect(read).toBeGreaterThan(-1);
        expect(read).toBeLessThan(main.indexOf('requestPools(config'));
    });

    it('refuses when the backend is not selected, naming the variable and the command that adds it', () => {
        const refusal = refusalFor({});
        expect(refusal.message).toContain('SECRETS_BACKEND is required');
        expect(refusal.message).toContain('npm run secrets:init');
    });

    it('refuses an external backend that lacks the operation key, even though it needs no data keys', () => {
        const refusal = refusalFor({
            SECRETS_BACKEND: 'aws',
            SECRETS_AWS_REGION: 'eu-west-1',
            SECRETS_AWS_PREFIX: 'factory/test',
            AWS_ROLE_ARN: 'arn:aws:iam::000000000000:role/example',
            AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/token',
        });
        expect(refusal.message).toContain('SECRETS_OPERATION_KEY is required');
    });

    it.each(['SECRETS_VAULT_ADDR', 'SECRETS_VAULT_MOUNT', 'SECRETS_VAULT_PREFIX', 'SECRETS_VAULT_AUTH'])(
        'refuses a vault backend that lacks %s, naming it',
        (missing) => {
            const env: Record<string, string> = {
                SECRETS_BACKEND: 'vault',
                SECRETS_OPERATION_KEY: Buffer.alloc(32, 7).toString('base64'),
                SECRETS_FINGERPRINT_KEY: Buffer.alloc(32, 8).toString('base64'),
                SECRETS_VAULT_ADDR: 'http://127.0.0.1:8200',
                SECRETS_VAULT_MOUNT: 'secret',
                SECRETS_VAULT_PREFIX: 'factory/test',
                SECRETS_VAULT_AUTH: 'token',
                SECRETS_VAULT_TOKEN: SENTINEL,
            };
            delete env[missing];
            const refusal = refusalFor(env);
            expect(refusal.message).toContain(`${missing} is required`);
            expect(refusal.message).not.toContain(SENTINEL);
        }
    );

    it('refuses a gcp backend that lacks the project, naming it', () => {
        expect(
            refusalFor({
                SECRETS_BACKEND: 'gcp',
                SECRETS_OPERATION_KEY: Buffer.alloc(32, 7).toString('base64'),
                SECRETS_FINGERPRINT_KEY: Buffer.alloc(32, 8).toString('base64'),
            }).message
        ).toContain('SECRETS_GCP_PROJECT is required');
    });

    it('refuses when the keys are missing, even offline', () => {
        expect(refusalFor({ SECRETS_BACKEND: 'database' }).message).toContain('SECRETS_DATA_KEYS is required');
    });

    it('refuses an invalid key without echoing it', () => {
        const refusal = refusalFor({
            SECRETS_BACKEND: 'database',
            SECRETS_DATA_KEYS: `k1:${SENTINEL}`,
            SECRETS_ACTIVE_KEY_ID: 'k1',
        });
        expect(refusal.message).toContain('SECRETS_DATA_KEYS');
        expect(refusal.message).not.toContain(SENTINEL);
    });
});
