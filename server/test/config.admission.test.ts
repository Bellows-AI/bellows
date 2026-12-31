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

    it('has no spend limit unless the operator sets one', () => {
        expect(loadConfig(BASE, NONE).orchestration.maxTreeTokens).toBeUndefined();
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

    it('has no spend limit unless the operator sets one', () => {
        expect(loadConfig(BASE, NONE).orchestration.maxTreeTokens).toBeUndefined();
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

    it('defaults to depth 2, 10 children and 100 descendants, and reads the variables', () => {
        expect(loadConfig(BASE, NONE).orchestration).toEqual({ maxDepth: 2, maxChildren: 10, maxDescendants: 100 });
        expect(loadConfig(BASE, NONE).orchestration).toEqual(ORCHESTRATION_DEFAULTS);
        const env = {
            ...BASE,
            ORCHESTRATION_MAX_DEPTH: '3',
            ORCHESTRATION_MAX_CHILDREN: '25',
            ORCHESTRATION_MAX_DESCENDANTS: '400',
            ORCHESTRATION_MAX_TREE_TOKENS: '5000000',
        };
        expect(loadConfig(env, NONE).orchestration).toEqual({
            maxDepth: 3,
            maxChildren: 25,
            maxDescendants: 400,
            maxTreeTokens: 5_000_000,
        });
    });

    it('has no spend limit unless the operator sets one', () => {
        expect(loadConfig(BASE, NONE).orchestration.maxTreeTokens).toBeUndefined();
    });

    it.each(['0', '-1', '2.5', 'many'])('refuses %s, naming the variable', (raw) => {
        expect(() => loadConfig({ ...BASE, ORCHESTRATION_MAX_DEPTH: raw }, NONE)).toThrow(
            /ORCHESTRATION_MAX_DEPTH must be a positive integer/
        );
        expect(() => loadConfig({ ...BASE, ORCHESTRATION_MAX_DESCENDANTS: raw }, NONE)).toThrow(
            /ORCHESTRATION_MAX_DESCENDANTS must be a positive integer/
        );
        expect(() => loadConfig({ ...BASE, ORCHESTRATION_MAX_TREE_TOKENS: raw }, NONE)).toThrow(
            /ORCHESTRATION_MAX_TREE_TOKENS must be a positive integer/
        );
    });
});
