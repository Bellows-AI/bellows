import type { ProviderConnectionMeta } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import type { WorkspacePayload } from '../src/api/useWorkspace.js';
import { saveReason } from '../src/providers/executor-form.js';
import {
    canManage,
    cantRunCause,
    cantRunSentence,
    isEmptySetup,
    myDefaultId,
    orgDefaultId,
    moveTargets,
    providerGroups,
    providerStatePills,
    removeBranchOf,
} from '../src/providers/provider-groups.js';

const connection = (id: string, scope: 'org' | 'personal'): ProviderConnectionMeta => ({
    id,
    name: id,
    provider: 'anthropic',
    scope,
    baseUrl: null,
    hasKey: true,
    cantRun: null,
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
    defaults: { userExecutorId: null, orgExecutorId: null },
    ...over,
});

describe('providerGroups', () => {
    const connections = [connection('c-org', 'org'), connection('c-mine', 'personal')];
    const data = workspace({
        orgExecutors: [org('o1', 'c-org', true)],
        executors: [personal('p1', 'c-mine'), personal('stray', null)],
    });

    it('puts each executor under its provider and the rest in one trailing group', () => {
        const groups = providerGroups(data, connections, 'all');
        expect(groups.map((g) => [g.connection?.id ?? null, g.executors.map((e) => e.id)])).toEqual([
            ['c-org', ['o1']],
            ['c-mine', ['p1']],
            [null, ['stray']],
        ]);
    });

    it('filters by scope, keeping a provider that holds an executor in the filter', () => {
        expect(providerGroups(data, connections, 'org').map((g) => g.connection?.id)).toEqual(['c-org']);
        expect(providerGroups(data, connections, 'personal').map((g) => g.connection?.id)).toEqual([
            'c-mine',
            undefined,
        ]);
        const crossed = workspace({ orgExecutors: [org('o2', 'c-mine')] });
        expect(providerGroups(crossed, connections, 'org').map((g) => g.connection?.id)).toEqual(['c-org', 'c-mine']);
    });

    it('carries the model the poll names, and null where the profile names none', () => {
        const withModel = workspace({
            orgExecutors: [{ ...org('o1', 'c-org'), model: 'claude-sonnet-5-5' }],
            executors: [personal('p1', 'c-mine')],
        });
        const [first, second] = providerGroups(withModel, connections, 'all');
        expect(first?.executors[0]?.model).toBe('claude-sonnet-5-5');
        expect(second?.executors[0]?.model).toBeNull();
    });
});

describe('the defaults', () => {
    const rows = { executors: [personal('p1', 'c')], orgExecutors: [org('o1', 'c'), org('o2', 'c')] };

    it('reads the configured defaults, so the member’s own pick of the organization default is told from the fallback', () => {
        const fallback = workspace({
            ...rows,
            defaultExecutor: { scope: 'org', name: 'o1' },
            defaults: { userExecutorId: null, orgExecutorId: 'o1' },
        });
        expect([myDefaultId(fallback), orgDefaultId(fallback)]).toEqual([null, 'o1']);
        const pinned = workspace({
            ...rows,
            defaultExecutor: { scope: 'org', name: 'o1' },
            defaults: { userExecutorId: 'o1', orgExecutorId: 'o1' },
        });
        expect([myDefaultId(pinned), orgDefaultId(pinned)]).toEqual(['o1', 'o1']);
        const flags = providerGroups(pinned, [connection('c', 'org')], 'all')[0]?.executors.map((e) => [
            e.id,
            e.mine,
            e.orgDefault,
        ]);
        expect(flags).toEqual([
            ['o1', true, true],
            ['o2', false, false],
            ['p1', false, false],
        ]);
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

    it('confirms the removal of a provider nothing runs on and moves the executors of one that is in use', () => {
        expect(removeBranchOf([])).toBe('confirm');
        expect(removeBranchOf([{ id: 'x' } as never])).toBe('move');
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

describe('providerStatePills', () => {
    it('names the reason a provider cannot run, and nothing for one that can', () => {
        expect(providerStatePills(connection('c', 'org'))).toEqual([]);
        expect(providerStatePills({ ...connection('c', 'org'), cantRun: { reason: 'deactivated' } })).toEqual([
            'Deactivated',
        ]);
        expect(providerStatePills({ ...connection('c', 'org'), cantRun: { reason: 'not_allowed' } })).toEqual([
            'Not allowed',
        ]);
        expect(providerStatePills({ ...connection('c', 'org'), cantRun: { reason: 'key_rejected' } })).toEqual([
            'Key rejected',
        ]);
    });

    it('says an out-of-budget provider', () => {
        const spent = {
            ...connection('c', 'org'),
            cantRun: {
                reason: 'budget_exhausted' as const,
                rejectedAt: '2026-11-27T10:30:00.000Z',
                message: 'Budget has been exceeded! Max budget: 10.0',
            },
        };
        expect(providerStatePills(spent)).toEqual(['Out of budget']);
        expect(cantRunSentence(spent, 'budget_exhausted')).toBe(
            'Anthropic reported this key out of budget on 2026-11-27 10:30:00 UTC: Budget has been exceeded! Max budget: 10.0.'
        );
        expect(cantRunCause('Team', 'budget_exhausted')).toBe('provider Team is out of budget');
    });

    it('reads a payload without cantRun as a provider that can run', () => {
        const { cantRun: _cantRun, ...bare } = connection('c', 'org');
        expect(providerStatePills(bare as ProviderConnectionMeta)).toEqual([]);
    });
});

describe('moveTargets', () => {
    const row = (scope: 'org' | 'personal', type = 'claude-code') =>
        providerGroups(
            workspace(
                scope === 'org'
                    ? { orgExecutors: [{ ...org('x', 'src'), type }] }
                    : { executors: [{ ...personal('x', 'src'), type }] }
            ),
            [connection('src', scope)],
            'all'
        )[0]!.executors[0]!;
    const off = { ...connection('off', 'org'), cantRun: { reason: 'deactivated' as const } };
    const all = [
        connection('src', 'org'),
        connection('ok', 'org'),
        connection('mine', 'personal'),
        off,
        { ...connection('openai', 'org'), provider: 'openai' as const },
    ];

    it('keeps providers that run every agent, are not the source and can run; org executors need org providers', () => {
        expect(moveTargets(all[0]!, [row('org')], all).map((c) => c.id)).toEqual(['ok']);
    });

    it('lets a personal executor use a personal or an organization provider', () => {
        expect(moveTargets(all[0]!, [row('personal')], all).map((c) => c.id)).toEqual(['ok', 'mine']);
    });

    it('needs the provider to run every executor’s agent', () => {
        const sub = { ...connection('sub', 'org'), provider: 'subscription' as const };
        const pool = [...all, sub];
        expect(moveTargets(all[0]!, [row('personal', 'opencode')], pool).map((c) => c.id)).toEqual([
            'ok',
            'mine',
            'openai',
        ]);
        expect(moveTargets(all[0]!, [row('personal'), row('personal', 'opencode')], pool).map((c) => c.id)).toEqual([
            'ok',
            'mine',
        ]);
    });
});
