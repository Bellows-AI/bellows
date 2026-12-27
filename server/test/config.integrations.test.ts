import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { captureLogs } from './helpers-log.js';

const BASE = {
    DATABASE_URL: 'postgres://factory:factory@127.0.0.1:5432/factory_dev',
    GITHUB_APP_ID: '123',
    GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\nshape-checked-only\n-----END RSA PRIVATE KEY-----',
};

const load = (env: NodeJS.ProcessEnv) => loadConfig({ ...BASE, ...env });

afterEach(() => {
    vi.restoreAllMocks();
});

describe('integrations.jira', () => {
    it('ATLASSIAN_CLIENT_ID and SECRET configure Jira with the default Atlassian URLs', () => {
        expect(load({ ATLASSIAN_CLIENT_ID: 'cid', ATLASSIAN_CLIENT_SECRET: 'csecret' }).integrations.jira).toEqual({
            clientId: 'cid',
            clientSecret: 'csecret',
            authorizeUrl: 'https://auth.atlassian.com/authorize',
            tokenUrl: 'https://auth.atlassian.com/oauth/token',
            apiOrigin: 'https://api.atlassian.com',
        });
    });

    it('only one of the two refuses the boot naming the other', () => {
        expect(() => load({ ATLASSIAN_CLIENT_ID: 'cid' })).toThrow(/ATLASSIAN_CLIENT_SECRET is not set/);
        expect(() => load({ ATLASSIAN_CLIENT_SECRET: 'csecret' })).toThrow(/ATLASSIAN_CLIENT_ID is not set/);
    });

    it('neither leaves Jira unconfigured, which never fails the boot', () => {
        expect(load({}).integrations.jira).toBeNull();
    });

    it('an override URL warns once and must be absolute http(s)', () => {
        const captured = captureLogs();
        const env = { ATLASSIAN_CLIENT_ID: 'cid', ATLASSIAN_CLIENT_SECRET: 'csecret' };
        expect(load(env).integrations.jira).not.toBeNull();
        expect(captured.of('config')).toEqual([]);
        const config = load({
            ...env,
            ATLASSIAN_API_URL: 'http://127.0.0.1:9999/',
            ATLASSIAN_TOKEN_URL: 'http://127.0.0.1:9999/t',
        });
        expect(config.integrations.jira?.apiOrigin).toBe('http://127.0.0.1:9999');
        expect(config.integrations.jira?.tokenUrl).toBe('http://127.0.0.1:9999/t');
        expect(captured.of('config')).toHaveLength(1);
        expect(String(captured.of('config')[0]?.[1])).toContain('Atlassian');
        captured.stop();
        for (const name of ['ATLASSIAN_AUTHORIZE_URL', 'ATLASSIAN_TOKEN_URL', 'ATLASSIAN_API_URL']) {
            expect(() => load({ ...env, [name]: 'not a url' })).toThrow(new RegExp(name));
            expect(() => load({ ...env, [name]: 'ftp://example.test/x' })).toThrow(new RegExp(name));
        }
    });
});

describe('integrations.linear', () => {
    it('LINEAR_CLIENT_ID and SECRET configure Linear with the default Linear URLs', () => {
        expect(load({ LINEAR_CLIENT_ID: 'lid', LINEAR_CLIENT_SECRET: 'lsecret' }).integrations.linear).toEqual({
            clientId: 'lid',
            clientSecret: 'lsecret',
            authorizeUrl: 'https://linear.app/oauth/authorize',
            apiOrigin: 'https://api.linear.app',
        });
    });

    it('is both or neither, naming the missing half', () => {
        expect(() => load({ LINEAR_CLIENT_ID: 'lid' })).toThrow(/LINEAR_CLIENT_SECRET is not set/);
        expect(() => load({ LINEAR_CLIENT_SECRET: 'lsecret' })).toThrow(/LINEAR_CLIENT_ID is not set/);
    });

    it('is null when unset, whatever Jira is', () => {
        expect(load({}).integrations.linear).toBeNull();
        expect(load({ ATLASSIAN_CLIENT_ID: 'cid', ATLASSIAN_CLIENT_SECRET: 'cs' }).integrations.linear).toBeNull();
    });

    it('an override URL warns once and must be absolute http(s)', () => {
        const captured = captureLogs();
        const env = { LINEAR_CLIENT_ID: 'lid', LINEAR_CLIENT_SECRET: 'lsecret' };
        expect(load(env).integrations.linear).not.toBeNull();
        expect(captured.of('config')).toEqual([]);
        const config = load({
            ...env,
            LINEAR_API_URL: 'http://127.0.0.1:9999/linear/',
            LINEAR_AUTHORIZE_URL: 'http://127.0.0.1:9999/linear/authorize',
        });
        expect(config.integrations.linear?.apiOrigin).toBe('http://127.0.0.1:9999/linear');
        expect(config.integrations.linear?.authorizeUrl).toBe('http://127.0.0.1:9999/linear/authorize');
        expect(captured.of('config')).toHaveLength(1);
        expect(String(captured.of('config')[0]?.[1])).toContain('Linear');
        captured.stop();
        for (const name of ['LINEAR_AUTHORIZE_URL', 'LINEAR_API_URL']) {
            expect(() => load({ ...env, [name]: 'not a url' })).toThrow(new RegExp(name));
            expect(() => load({ ...env, [name]: 'ftp://example.test/x' })).toThrow(new RegExp(name));
        }
    });
});

const posthog = (env: NodeJS.ProcessEnv) => load(env).posthog;

describe('POSTHOG_PROJECT_TOKEN and POSTHOG_HOST', () => {
    it('is off with no token, whatever the host says', () => {
        expect(posthog({})).toBeNull();
        expect(posthog({ POSTHOG_PROJECT_TOKEN: ' ', POSTHOG_HOST: 'https://eu.i.posthog.com' })).toBeNull();
    });

    it('is on with a token and a host, kept as an origin', () => {
        expect(posthog({ POSTHOG_PROJECT_TOKEN: 'phc_abc', POSTHOG_HOST: 'https://eu.i.posthog.com/' })).toEqual({
            token: 'phc_abc',
            host: 'https://eu.i.posthog.com',
        });
    });

    it('refuses a token that is not a project token, without printing it', () => {
        const env = { POSTHOG_PROJECT_TOKEN: 'phx_personal', POSTHOG_HOST: 'https://eu.i.posthog.com' };
        expect(() => posthog(env)).toThrow(/POSTHOG_PROJECT_TOKEN must be/);
        expect(() => posthog(env)).not.toThrow(/phx_personal/);
    });

    it('refuses a token with no usable host', () => {
        for (const POSTHOG_HOST of [undefined, '', 'eu.i.posthog.com', 'ftp://eu.i.posthog.com']) {
            expect(() => posthog({ POSTHOG_PROJECT_TOKEN: 'phc_abc', POSTHOG_HOST })).toThrow(/POSTHOG_HOST must be/);
        }
    });
});
