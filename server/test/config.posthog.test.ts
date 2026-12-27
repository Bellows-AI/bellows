import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const BASE = {
    DATABASE_URL: 'postgres://factory:factory@127.0.0.1:5432/factory_dev',
    GITHUB_APP_ID: '123',
    GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\nshape-checked-only\n-----END RSA PRIVATE KEY-----',
};

const load = (env: NodeJS.ProcessEnv) => loadConfig({ ...BASE, ...env }).posthog;

describe('POSTHOG_PROJECT_TOKEN and POSTHOG_HOST', () => {
    it('is off with no token, whatever the host says', () => {
        expect(load({})).toBeNull();
        expect(load({ POSTHOG_PROJECT_TOKEN: ' ', POSTHOG_HOST: 'https://eu.i.posthog.com' })).toBeNull();
    });

    it('is on with a token and a host, kept as an origin', () => {
        expect(load({ POSTHOG_PROJECT_TOKEN: 'phc_abc', POSTHOG_HOST: 'https://eu.i.posthog.com/' })).toEqual({
            token: 'phc_abc',
            host: 'https://eu.i.posthog.com',
        });
    });

    it('refuses a token that is not a project token, without printing it', () => {
        const env = { POSTHOG_PROJECT_TOKEN: 'phx_personal', POSTHOG_HOST: 'https://eu.i.posthog.com' };
        expect(() => load(env)).toThrow(/POSTHOG_PROJECT_TOKEN must be/);
        expect(() => load(env)).not.toThrow(/phx_personal/);
    });

    it('refuses a token with no usable host', () => {
        for (const POSTHOG_HOST of [undefined, '', 'eu.i.posthog.com', 'ftp://eu.i.posthog.com']) {
            expect(() => load({ POSTHOG_PROJECT_TOKEN: 'phc_abc', POSTHOG_HOST })).toThrow(/POSTHOG_HOST must be/);
        }
    });
});
