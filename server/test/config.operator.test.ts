import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const BASE = { DATABASE_URL: 'postgres://factory:factory@127.0.0.1:5432/factory_dev' };
const NONE = { mode: 'none' } as const;
const CLOUD = {
    ...BASE,
    DEPLOYMENT_MODE: 'cloud',
    PLAN_DEFAULT_MAX_RUNNING: '1',
    PLAN_DEFAULT_MAX_QUEUED: '10',
    PLAN_DEFAULT_MAX_WALL_SECONDS: '3600',
    PLAN_DEFAULT_MAX_TOKENS: '1000000',
    PLAN_DEFAULT_MAX_STORAGE_BYTES: '1048576',
    PLAN_DEFAULT_MAX_RETENTION_DAYS: '7',
};

describe('the operator principal (OPERATOR_GITHUB_IDS)', () => {
    it('is nobody when unset or empty', () => {
        expect(loadConfig(CLOUD, NONE).operatorGithubIds).toEqual([]);
        expect(loadConfig({ ...CLOUD, OPERATOR_GITHUB_IDS: '' }, NONE).operatorGithubIds).toEqual([]);
        expect(loadConfig(BASE, NONE).operatorGithubIds).toEqual([]);
    });

    it('reads a comma-separated list of numeric GitHub user ids', () => {
        expect(loadConfig({ ...CLOUD, OPERATOR_GITHUB_IDS: '101, 202,303' }, NONE).operatorGithubIds).toEqual([
            101, 202, 303,
        ]);
    });

    it.each(['octocat', '12a', '0', '-5', '1,,2'])('refuses %s, naming the variable', (raw) => {
        expect(() => loadConfig({ ...CLOUD, OPERATOR_GITHUB_IDS: raw }, NONE)).toThrow(
            /OPERATOR_GITHUB_IDS must be a comma-separated list of GitHub user ids/
        );
    });

    it('refuses a self-hosted board with an operator: only cloud mode reads an organization status', () => {
        expect(() => loadConfig({ ...BASE, OPERATOR_GITHUB_IDS: '101' }, NONE)).toThrow(
            /OPERATOR_GITHUB_IDS needs DEPLOYMENT_MODE=cloud/
        );
    });
});

describe('invite-only sign-up (INVITE_REQUEST_URL)', () => {
    const URL_SET = 'https://example.com/#invite';

    it('is open when unset or empty, and carries the URL when set', () => {
        expect(loadConfig(CLOUD, NONE).inviteRequestUrl).toBeNull();
        expect(loadConfig({ ...CLOUD, INVITE_REQUEST_URL: '' }, NONE).inviteRequestUrl).toBeNull();
        expect(loadConfig({ ...CLOUD, INVITE_REQUEST_URL: URL_SET }, NONE).inviteRequestUrl).toBe(URL_SET);
    });

    it('refuses to boot on anything but an http(s) URL, or on a self-hosted board', () => {
        for (const raw of ['bellows', 'javascript:alert(1)', 'https://']) {
            expect(() => loadConfig({ ...CLOUD, INVITE_REQUEST_URL: raw }, NONE)).toThrow(/must be an http\(s\) URL/);
        }
        expect(() => loadConfig({ ...BASE, INVITE_REQUEST_URL: URL_SET }, NONE)).toThrow(/needs DEPLOYMENT_MODE=cloud/);
    });
});
