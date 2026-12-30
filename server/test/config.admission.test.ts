import { describe, expect, it } from 'vitest';
import { ORCHESTRATION_DEFAULTS } from '../src/db/jobs/job-store-orchestration.js';
import { loadConfig } from '../src/config.js';

const BASE = { DATABASE_URL: 'postgres://factory:factory@127.0.0.1:5432/factory_dev' };
const NONE = { mode: 'none' } as const;

describe('admission budgets (issue #831)', () => {
    it('are unlimited when unset', () => {
        expect(loadConfig(BASE, NONE).admission).toEqual({});
    });

    it('read each scope from its own variable', () => {
        const env = {
            ...BASE,
            ADMISSION_MAX_RUNNING: '20',
            ADMISSION_MAX_RUNNING_PER_ORG: '8',
            ADMISSION_MAX_RUNNING_PER_REPO: '3',
        };
        expect(loadConfig(env, NONE).admission).toEqual({ global: 20, org: 8, repo: 3 });
    });

    it.each(['0', '-1', '2.5', 'many'])('refuses %s, naming the variable', (raw) => {
        expect(() => loadConfig({ ...BASE, ADMISSION_MAX_RUNNING_PER_REPO: raw }, NONE)).toThrow(
            /ADMISSION_MAX_RUNNING_PER_REPO must be a positive integer/
        );
    });
});

describe('replay cap (REPLAY_MAX_ACTIVE_PER_ORG)', () => {
    it('defaults to 2 when unset', () => {
        expect(loadConfig(BASE, NONE).replayMaxActivePerOrg).toBe(2);
    });

    it('defaults to 2 when empty', () => {
        expect(loadConfig({ ...BASE, REPLAY_MAX_ACTIVE_PER_ORG: '' }, NONE).replayMaxActivePerOrg).toBe(2);
    });

    it('reads the variable', () => {
        expect(loadConfig({ ...BASE, REPLAY_MAX_ACTIVE_PER_ORG: '5' }, NONE).replayMaxActivePerOrg).toBe(5);
    });

    it.each(['0', '-1', '2.5', 'many'])('refuses %s, naming the variable', (raw) => {
        expect(() => loadConfig({ ...BASE, REPLAY_MAX_ACTIVE_PER_ORG: raw }, NONE)).toThrow(
            /REPLAY_MAX_ACTIVE_PER_ORG must be a positive integer/
        );
    });
});

describe('orchestration caps', () => {
    it('accepts the longest ancestor chain and refuses a depth above it, naming the limit', () => {
        expect(loadConfig({ ...BASE, ORCHESTRATION_MAX_DEPTH: '32' }, NONE).orchestration.maxDepth).toBe(32);
        expect(() => loadConfig({ ...BASE, ORCHESTRATION_MAX_DEPTH: '33' }, NONE)).toThrow(
            /ORCHESTRATION_MAX_DEPTH must be at most 32/
        );
    });

    it('defaults to depth 1 and 10 children, and reads both variables', () => {
        expect(loadConfig(BASE, NONE).orchestration).toEqual({ maxDepth: 1, maxChildren: 10 });
        expect(loadConfig(BASE, NONE).orchestration).toEqual(ORCHESTRATION_DEFAULTS);
        const env = { ...BASE, ORCHESTRATION_MAX_DEPTH: '3', ORCHESTRATION_MAX_CHILDREN: '25' };
        expect(loadConfig(env, NONE).orchestration).toEqual({ maxDepth: 3, maxChildren: 25 });
    });

    it.each(['0', '-1', '2.5', 'many'])('refuses %s, naming the variable', (raw) => {
        expect(() => loadConfig({ ...BASE, ORCHESTRATION_MAX_DEPTH: raw }, NONE)).toThrow(
            /ORCHESTRATION_MAX_DEPTH must be a positive integer/
        );
    });
});
