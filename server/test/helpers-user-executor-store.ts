import { isDeepStrictEqual } from 'node:util';
import {
    ExecutorConnectionRefusedError,
    MIGRATION_PENDING_MESSAGE,
    MISSING_CONNECTION_MESSAGE,
} from '../src/db/executor-connection-selection.js';
import { type DefaultResolution, selectedMessage } from '../src/db/executor-default-store.js';
import {
    ConfiguredDefaultUnusableError,
    type DefaultSelection,
    ExecutorDefaultNotFoundError,
    ExecutorDefaultProtectedError,
    ExecutorIdentityError,
    ExecutorSuspendedError,
    type ExecutorProfile,
    type UserExecutorStore,
} from '../src/db/user-executor-store.js';
import { type ConnectionSelectionRefusal, DEFAULT_GATE_FIX_ROUNDS, USER_SCOPE } from '@factory-ai/core/contract';

export interface MemoryUserExecutorStore extends UserExecutorStore {
    /**
     * Every row, personal and org alike, so a test can assert what a PUT wrote, what it replaced,
     * and that an org row survived a personal save.
     */
    rows(): {
        id: string;
        userId: string | null;
        name: string;
        type: string;
        config: Record<string, unknown>;
        gateFixRounds: number;
        createdBy: string | null;
        suspended: boolean;
        runnerClass: string | null;
    }[];
    /** A row the provider migration suspended (docs/persistence.md): no connection, the reason recorded. */
    seedMigrationSuspended(input: {
        userId: string | null;
        name: string;
        type: string;
        reason: string;
        config?: Record<string, unknown>;
    }): string;
    /** A row the provider migration has not reached yet: no connection, pending. */
    seedMigrationPending(input: { userId: string | null; name: string; type: string }): string;
}

/**
 * An in-memory UserExecutorStore, for route tests that need no database. The SQL behind it
 * is covered by server/test-db, which needs a container. The scope semantics mirror the SQL: a
 * NULL owner is the org scope, personal rows key on their owner, and a name may exist once per
 * ownership — the coalesce index's shape, simulated with a keyed lookup.
 */
export function memoryUserExecutorStore(
    /** The selection rule the SQL store runs in its transaction; a refusal it returns is thrown. Absent: every id passes. */
    refuseSelection: (selection: {
        owner: string | null;
        connectionId: string;
        type: string;
        model: unknown;
    }) => ConnectionSelectionRefusal | null = () => null
): MemoryUserExecutorStore {
    const judge = (owner: string | null, connectionId: string | null, type: string, config: unknown) => {
        if (connectionId === null) throw new ExecutorConnectionRefusedError('missing', MISSING_CONNECTION_MESSAGE);
        const model = typeof config === 'object' && config !== null ? (config as { model?: unknown }).model : undefined;
        const refusal = refuseSelection({ owner, connectionId, type, model });
        if (refusal) throw new ExecutorConnectionRefusedError(refusal.reason, refusal.message);
    };
    interface Row {
        id: string;
        userId: string | null;
        name: string;
        type: string;
        config: Record<string, unknown>;
        gateFixRounds: number;
        createdBy: string | null;
        suspended: boolean;
        runnerClass: string | null;
        description: string;
        providerConnectionId: string | null;
        suspendedReason?: string;
        pending?: boolean;
        position: number;
        createdAt: string;
        updatedAt: string;
    }
    const rows: Row[] = [];
    const ownerKey = (owner: string | null) => owner ?? '';
    /** The configured defaults (migration 169) by owner: the executor id each names. */
    const selections = new Map<string, string>();
    const selectionOf = (owner: string | null): DefaultSelection | null => {
        const id = selections.get(ownerKey(owner));
        const row = rows.find((r) => r.id === id);
        if (!row) return null;
        return {
            owner,
            executorId: row.id,
            scope: row.userId === null ? 'org' : 'user',
            name: row.name,
            suspended: row.suspended,
        };
    };
    /** The SQL's guard: refuses while `owner`'s selection names one of the rows. */
    const assertUnselected = (targets: readonly { id: string; name: string }[], owner: string | null) => {
        const held = targets.find((row) => selections.get(ownerKey(owner)) === row.id);
        if (held) throw new ExecutorDefaultProtectedError(held.id, `The executor "${held.name}" is a default executor`);
    };
    /** The SQL's guard for an org row leaving the organization scope: refuse with counts unless `resolution` clears or re-points. */
    const resolveOrphaned = (target: Row, keep: string | null, resolution?: DefaultResolution) => {
        const held = [...selections].filter(([owner, id]) => id === target.id && (owner === '' || owner !== keep));
        if (held.length === 0) return;
        if (!resolution) {
            const counts = {
                organization: held.some(([owner]) => owner === ''),
                members: held.filter(([owner]) => owner !== '').length,
            };
            throw new ExecutorDefaultProtectedError(target.id, selectedMessage(target.name, counts), counts);
        }
        if ('clear' in resolution) {
            for (const [owner] of held) selections.delete(owner);
            return;
        }
        const next = rows.find((r) => r.id === resolution.replaceWith && r.userId === null && r.id !== target.id);
        if (!next) throw new ExecutorDefaultNotFoundError('No other organization executor to replace the default with');
        if (next.suspended) throw new ExecutorSuspendedError(`The organization executor "${next.name}" is suspended`);
        for (const [owner] of held) selections.set(owner, next.id);
    };
    let nextId = 1;
    const at = () => new Date().toISOString();
    const uuid = () => {
        const id = `${String(nextId).padStart(8, '0')}-0000-4000-8000-${String(nextId).padStart(12, '0')}`;
        nextId += 1;
        return id;
    };

    /** The one conflict a name-uniqueness index can raise, shaped like postgres' own error. */
    const nameTaken = (name: string, scope: string): Error =>
        Object.assign(new Error(`an executor named "${name}" already exists in the ${scope} scope`), {
            code: '23505',
        });

    const assertFree = (userId: string | null, name: string) => {
        if (rows.some((r) => r.userId === userId && r.name === name))
            throw nameTaken(name, userId ? 'personal' : 'org');
    };

    const byScope = (userId: string | null) =>
        rows.filter((r) => r.userId === userId).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));

    /** The SQL list reads' `overrides_connection`: a stored credential, an `{env:NAME}` reference or an endpoint in the config. */
    const overridesConnection = (config: Record<string, unknown>) =>
        /\{env:|"[a-z_]*base_?url"|"[a-z_]*(api_?key|auth_?token|access_?token|secret_?access_?key|password)"/i.test(
            JSON.stringify(config)
        );
    const toProfile = (r: Row): ExecutorProfile => ({
        id: r.id,
        name: r.name,
        type: r.type,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        gateFixRounds: r.gateFixRounds,
        createdBy: r.createdBy,
        suspended: r.suspended,
        runnerClass: r.runnerClass,
        description: r.description,
        providerConnectionId: r.providerConnectionId,
        suspendedReason: r.suspendedReason ?? null,
        configOverridesConnection: overridesConnection(r.config),
        model: typeof r.config.model === 'string' && r.config.model !== '' ? r.config.model : null,
    });

    return {
        rows: () =>
            rows.map((r) => ({
                id: r.id,
                userId: r.userId,
                name: r.name,
                type: r.type,
                config: structuredClone(r.config),
                gateFixRounds: r.gateFixRounds,
                createdBy: r.createdBy,
                suspended: r.suspended,
                runnerClass: r.runnerClass,
            })),

        seedMigrationPending({ userId, name, type }) {
            const id = uuid();
            rows.push({
                id,
                userId,
                name,
                type,
                config: {},
                gateFixRounds: DEFAULT_GATE_FIX_ROUNDS,
                createdBy: null,
                suspended: false,
                runnerClass: null,
                description: '',
                providerConnectionId: null,
                pending: true,
                position: byScope(userId).length,
                createdAt: at(),
                updatedAt: at(),
            });
            return id;
        },

        seedMigrationSuspended({ userId, name, type, reason, config = {} }) {
            const id = uuid();
            rows.push({
                id,
                userId,
                name,
                type,
                config,
                gateFixRounds: DEFAULT_GATE_FIX_ROUNDS,
                createdBy: null,
                suspended: true,
                runnerClass: null,
                description: '',
                providerConnectionId: null,
                suspendedReason: reason,
                position: byScope(userId).length,
                createdAt: at(),
                updatedAt: at(),
            });
            return id;
        },

        async replace(userId, executors) {
            const own = rows.filter((r) => r.userId === userId);
            const claimed = new Set<string>();
            const matched: (Row | undefined)[] = executors.map(() => undefined);
            for (const [index, executor] of executors.entries()) {
                if (executor.id === undefined) continue;
                const row = own.find((r) => r.id === executor.id);
                if (!row) throw new ExecutorIdentityError(`"${executor.id}" is not one of your executors`);
                if (claimed.has(row.id)) throw new ExecutorIdentityError(`executor id "${row.id}" is named twice`);
                claimed.add(row.id);
                matched[index] = row;
            }
            for (const [index, executor] of executors.entries()) {
                const row = executor.id === undefined ? own.find((r) => r.name === executor.name) : undefined;
                if (!row || claimed.has(row.id)) continue;
                claimed.add(row.id);
                matched[index] = row;
            }
            for (const [index, executor] of executors.entries()) {
                if (executor.providerConnectionId !== null) {
                    judge(userId, executor.providerConnectionId, executor.type, executor.config);
                    continue;
                }
                // Only the carried-back migration-suspended row, by id, unchanged, keeps no connection.
                const row = matched[index];
                const carried =
                    row !== undefined &&
                    executor.id === row.id &&
                    executor.type === row.type &&
                    row.providerConnectionId === null &&
                    (row.pending === true || (row.suspendedReason !== undefined && row.suspended)) &&
                    (executor.suspended ?? row.suspended) === row.suspended &&
                    isDeepStrictEqual(row.config, executor.config);
                if (!carried) {
                    const message = row?.pending ? MIGRATION_PENDING_MESSAGE : MISSING_CONNECTION_MESSAGE;
                    throw new ExecutorConnectionRefusedError('missing', message);
                }
            }
            const omitted = own.filter((r) => !claimed.has(r.id));
            assertUnselected(omitted, userId);
            for (const row of omitted) rows.splice(rows.indexOf(row), 1);
            const kept: Row[] = [];
            for (const [index, executor] of executors.entries()) {
                const row = matched[index];
                const fields = {
                    name: executor.name,
                    type: executor.type,
                    config: structuredClone(executor.config),
                    gateFixRounds: executor.gateFixRounds ?? DEFAULT_GATE_FIX_ROUNDS,
                    description: executor.description ?? '',
                    suspended: executor.suspended ?? row?.suspended ?? false,
                    providerConnectionId: executor.providerConnectionId,
                    position: index,
                    updatedAt: at(),
                };
                if (row) {
                    Object.assign(row, fields);
                    if (fields.providerConnectionId !== null) {
                        delete row.suspendedReason;
                        delete row.pending;
                    }
                }
                kept.push(
                    row ?? { id: uuid(), userId, createdBy: null, runnerClass: null, createdAt: at(), ...fields }
                );
            }
            // The list reads in the member's order, as the SQL's `position` gives it.
            for (const row of own.filter((r) => rows.includes(r))) rows.splice(rows.indexOf(row), 1);
            rows.push(...kept);
        },

        async removePersonal(userId, id) {
            const index = rows.findIndex((r) => r.id === id && r.userId === userId);
            if (index === -1) return false;
            assertUnselected([rows[index]!], userId);
            rows.splice(index, 1);
            return true;
        },

        async setPersonalSuspended(userId, id, suspended) {
            const row = rows.find((r) => r.id === id && r.userId === userId);
            if (!row) return null;
            if (row.pending) throw new ExecutorConnectionRefusedError('missing', MIGRATION_PENDING_MESSAGE);
            if (!suspended && row.providerConnectionId === null) {
                throw new ExecutorConnectionRefusedError('missing', MISSING_CONNECTION_MESSAGE);
            }
            row.suspended = suspended;
            row.updatedAt = at();
            return toProfile(row);
        },

        async setOrgSuspended(id, suspended) {
            const row = rows.find((r) => r.id === id && r.userId === null);
            if (!row) return null;
            if (row.pending) throw new ExecutorConnectionRefusedError('missing', MIGRATION_PENDING_MESSAGE);
            if (!suspended && row.providerConnectionId === null) {
                throw new ExecutorConnectionRefusedError('missing', MISSING_CONNECTION_MESSAGE);
            }
            row.suspended = suspended;
            row.updatedAt = at();
            return toProfile(row);
        },

        async list(userId) {
            return byScope(userId).map(toProfile);
        },

        async listWithConfigs(userId) {
            return byScope(userId).map((r) => ({ ...toProfile(r), config: structuredClone(r.config) }));
        },

        async configFor(userId, name, scope = USER_SCOPE) {
            const owner = scope === USER_SCOPE ? userId : null;
            const row = rows.find((r) => r.userId === owner && r.name === name);
            if (!row) return null;
            return {
                type: row.type,
                config: structuredClone(row.config),
                gateFixRounds: row.gateFixRounds,
                suspended: row.suspended,
                runnerClass: row.runnerClass,
                ...(row.providerConnectionId === null ? {} : { providerConnectionId: row.providerConnectionId }),
            };
        },

        async ready() {},

        // The fake stores configs as sent, so there is no stored credential to resolve.
        async claimConfigFor(userId, name, scope) {
            return this.configFor(userId, name, scope);
        },

        async listOrg() {
            return byScope(null).map(toProfile);
        },

        async listOrgWithConfigs() {
            return byScope(null).map((r) => ({ ...toProfile(r), config: structuredClone(r.config) }));
        },

        async createOrg(input) {
            assertFree(null, input.name);
            judge(null, input.providerConnectionId, input.type, input.config);
            const row: Row = {
                id: uuid(),
                userId: null,
                name: input.name,
                type: input.type,
                config: structuredClone(input.config),
                gateFixRounds: input.gateFixRounds ?? DEFAULT_GATE_FIX_ROUNDS,
                createdBy: input.createdBy,
                suspended: false,
                runnerClass: input.runnerClass ?? null,
                description: input.description ?? '',
                providerConnectionId: input.providerConnectionId,
                position: byScope(null).length,
                createdAt: at(),
                updatedAt: at(),
            };
            rows.push(row);
            return { ...toProfile(row), config: structuredClone(row.config) };
        },

        async updateOrg(id, patch) {
            const row = rows.find((r) => r.id === id && r.userId === null);
            if (!row) return null;
            if (row.pending && patch.providerConnectionId === undefined) {
                throw new ExecutorConnectionRefusedError('missing', MIGRATION_PENDING_MESSAGE);
            }
            judge(
                null,
                patch.providerConnectionId ?? row.providerConnectionId,
                patch.type ?? row.type,
                patch.config ?? row.config
            );
            if (patch.name !== undefined && patch.name !== row.name) {
                assertFree(null, patch.name);
                row.name = patch.name;
            }
            if (patch.type !== undefined) row.type = patch.type;
            if (patch.config !== undefined) row.config = structuredClone(patch.config);
            if (patch.gateFixRounds !== undefined) row.gateFixRounds = patch.gateFixRounds;
            if (patch.runnerClass !== undefined) row.runnerClass = patch.runnerClass;
            if (patch.description !== undefined) row.description = patch.description;
            if (patch.providerConnectionId !== undefined) row.providerConnectionId = patch.providerConnectionId;
            delete row.suspendedReason;
            if (patch.providerConnectionId !== undefined) delete row.pending;
            row.updatedAt = at();
            return { ...toProfile(row), config: structuredClone(row.config) };
        },

        async deleteOrg(id, resolution) {
            const index = rows.findIndex((r) => r.id === id && r.userId === null);
            if (index === -1) return false;
            resolveOrphaned(rows[index]!, null, resolution);
            rows.splice(index, 1);
            return true;
        },

        async changeScope(id, to, userId, resolution) {
            const row = rows.find((r) => r.id === id);
            if (!row) return null;
            if (to === USER_SCOPE) {
                if (row.userId !== null) return null;
                judge(userId, row.providerConnectionId, row.type, undefined);
                assertFree(userId, row.name);
                resolveOrphaned(row, userId, resolution);
                row.userId = userId;
                row.createdBy = null;
                // A personal profile names no runner class, as the row check holds in SQL.
                row.runnerClass = null;
                row.position = byScope(userId).length - 1;
            } else {
                // Only the caller's OWN personal row promotes.
                if (row.userId !== userId) return null;
                judge(null, row.providerConnectionId, row.type, undefined);
                assertFree(null, row.name);
                row.userId = null;
                row.createdBy = userId;
                row.position = byScope(null).length - 1;
            }
            row.updatedAt = at();
            return toProfile(row);
        },

        async orgCount() {
            return rows.filter((r) => r.userId === null).length;
        },

        async selectedDefault(owner) {
            return selectionOf(owner);
        },

        async selectDefault(owner, executorId) {
            const target = rows.find((r) => r.id === executorId && (r.userId === null || r.userId === owner));
            if (!target) throw new ExecutorDefaultNotFoundError(`No executor ${executorId} is available`);
            if (target.suspended) throw new ExecutorSuspendedError(`The executor "${target.name}" is suspended`);
            selections.set(ownerKey(owner), executorId);
            return {
                owner,
                executorId,
                scope: target.userId === null ? 'org' : 'user',
                name: target.name,
                suspended: false,
            };
        },

        async selectDefaultInTx(_tx, owner, executorId) {
            return this.selectDefault(owner, executorId);
        },

        async clearDefault(owner) {
            return selections.delete(ownerKey(owner));
        },

        async resolvedDefault(userId) {
            const configured = selectionOf(userId) ?? selectionOf(null);
            if (configured) {
                if (configured.suspended) {
                    throw new ConfiguredDefaultUnusableError(
                        'suspended',
                        configured.scope,
                        configured.name,
                        `The default ${configured.scope} executor "${configured.name}" is suspended`
                    );
                }
                return { scope: configured.scope, name: configured.name };
            }
            return null;
        },
    };
}
