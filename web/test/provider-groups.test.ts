import type { ProviderConnectionMeta } from '@factory-ai/core';
import { describe, expect, it } from 'vitest';
import type { WorkspacePayload } from '../src/api/useWorkspace.js';
import { saveReason } from '../src/providers/executor-form.js';
import {
    canManage,
    isEmptySetup,
    myDefaultId,
    orgDefaultId,
    providerGroups,
    removeBranchOf,
} from '../src/providers/provider-groups.js';

const connection = (id: string, scope: 'org' | 'personal'): ProviderConnectionMeta => ({
    id,
    name: id,
    provider: 'anthropic',
    scope,
    baseUrl: null,
    hasKey: true,
});
const CREATED = '2026-01-01T00:00:00.000Z';
const personal = (id: string, providerConnectionId: string | null) => ({
    id,
    name: id,
    type: 'claude-code',
    suspended: false,
    createdAt: CREATED,
    gateFixRounds: 3,
    providerConnectionId,
});
const org = (id: string, providerConnectionId: string | null, orgDefault = false) => ({
    id,
    name: id,
    type: 'claude-code',
    suspended: false,
    createdAt: CREATED,
    runnerClass: null,
    orgDefault,
    providerConnectionId,
});
const workspace = (over: Partial<WorkspacePayload> = {}): WorkspacePayload => ({
    executors: [],
    orgExecutors: [],
    defaultExecutor: null,
    ...over,
});
const NO_MODELS = new Map<string, string | null>();

describe('providerGroups', () => {
    const connections = [connection('c-org', 'org'), connection('c-mine', 'personal')];
    const data = workspace({
        orgExecutors: [org('o1', 'c-org', true)],
        executors: [personal('p1', 'c-mine'), personal('stray', null)],
    });

    it('puts each executor under its provider and the rest in one trailing group', () => {
        const groups = providerGroups(data, connections, 'all', NO_MODELS);
        expect(groups.map((g) => [g.connection?.id ?? null, g.executors.map((e) => e.id)])).toEqual([
            ['c-org', ['o1']],
            ['c-mine', ['p1']],
            [null, ['stray']],
        ]);
    });

    it('filters by scope, keeping a provider that holds an executor in the filter', () => {
        expect(providerGroups(data, connections, 'org', NO_MODELS).map((g) => g.connection?.id)).toEqual(['c-org']);
        expect(providerGroups(data, connections, 'personal', NO_MODELS).map((g) => g.connection?.id)).toEqual([
            'c-mine',
            undefined,
        ]);
        const crossed = workspace({ orgExecutors: [org('o2', 'c-mine')] });
        expect(providerGroups(crossed, connections, 'org', NO_MODELS).map((g) => g.connection?.id)).toEqual([
            'c-org',
            'c-mine',
        ]);
    });

    it('knows a model only where the member could read it', () => {
        const [first] = providerGroups(data, connections, 'all', new Map([['o1', 'claude-sonnet-5-5']]));
        expect(first?.executors[0]?.model).toBe('claude-sonnet-5-5');
        expect(providerGroups(data, connections, 'all', NO_MODELS)[0]?.executors[0]?.model).toBeNull();
    });
});

describe('the defaults', () => {
    it('reads the resolved default as the member’s own unless it is the organization default they fall back to', () => {
        const rows = { executors: [personal('p1', 'c')], orgExecutors: [org('o1', 'c', true), org('o2', 'c')] };
        expect(myDefaultId(workspace({ ...rows, defaultExecutor: { scope: 'user', name: 'p1' } }))).toBe('p1');
        expect(myDefaultId(workspace({ ...rows, defaultExecutor: { scope: 'org', name: 'o2' } }))).toBe('o2');
        expect(myDefaultId(workspace({ ...rows, defaultExecutor: { scope: 'org', name: 'o1' } }))).toBeNull();
        expect(myDefaultId(workspace(rows))).toBeNull();
        expect(orgDefaultId(workspace(rows))).toBe('o1');
    });
});

describe('isEmptySetup', () => {
    it('is true only for two answered, empty lists', () => {
        expect(isEmptySetup(workspace(), [])).toBe(true);
        expect(isEmptySetup(null, [])).toBe(false);
        expect(isEmptySetup(workspace(), null)).toBe(false);
        expect(isEmptySetup(workspace({ executors: [personal('p', null)] }), [])).toBe(false);
        expect(isEmptySetup(workspace(), [connection('c', 'org')])).toBe(false);
    });
});

describe('who manages what', () => {
    it('lets a member change their own and an admin the organization’s too', () => {
        expect(canManage('personal', false)).toBe(true);
        expect(canManage('org', false)).toBe(false);
        expect(canManage('org', true)).toBe(true);
    });

    it('confirms the removal of a provider nothing runs on and blocks one that is in use', () => {
        expect(removeBranchOf([])).toBe('confirm');
        expect(removeBranchOf([{ id: 'x' } as never])).toBe('blocked');
    });
});

describe('saveReason', () => {
    const facts = {
        name: 'Fresh',
        existing: [{ name: 'Taken' }],
        editingName: null,
        connection: connection('c-org', 'org'),
        scope: 'org' as const,
        agent: 'claude-code' as const,
        jsonOk: true,
        model: 'claude-sonnet-5-5',
    };

    it('lets a complete draft save', () => {
        expect(saveReason(facts)).toBeNull();
    });

    it.each([
        ['a name in use', { name: 'Taken' }, /already exists/],
        ['no provider', { connection: null }, 'Choose a provider.'],
        [
            'an organization executor on a personal provider',
            { connection: connection('c-mine', 'personal') },
            'An organization executor needs an organization provider.',
        ],
        ['invalid JSON', { jsonOk: false }, 'Fix the JSON in Advanced to save.'],
        ['no model', { model: ' ' }, 'Choose a model.'],
    ])('waits on %s', (_label, over, expected) => {
        const reason = saveReason({ ...facts, ...over });
        if (typeof expected === 'string') expect(reason).toBe(expected);
        else expect(reason).toMatch(expected);
    });
});
