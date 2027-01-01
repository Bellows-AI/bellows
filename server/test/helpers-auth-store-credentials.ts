import { hashToken, mintToken } from '../src/auth/session.js';
import type { AgentTokenView } from '../src/auth/agent-token-store.js';
import type { InviteStore } from '../src/auth/invite-store.js';
import type { OrgTokenIdentity, PendingSignIn } from '../src/auth/store.js';
import {
    createAuthState,
    ensureOrg,
    findLiveToken,
    keyOf,
    memberOf,
    membershipMethods,
    type AccessTokenRow,
    type AgentTokenRow,
    type AuthState,
    type MemoryAuthStore,
    nowIso,
    sessionMethods,
    STAMP,
    tokenIdOf,
    touch,
    userIdOf,
    viewToken,
} from './helpers-auth-store.js';
import { removalMethods } from './helpers-auth-store-removals.js';

/**
 * The rest of memoryAuthStore's methods — access tokens, pending sign-ins, tracked repos and
 * sign-in itself — split out of helpers-auth-store.ts purely because the combined file exceeded
 * the line-count ceiling. See that file for the shared state and the membership/session methods.
 */

function accessTokenMethods(
    state: AuthState
): Pick<
    MemoryAuthStore,
    | 'seedAccessToken'
    | 'accessTokens'
    | 'createAccessToken'
    | 'findPersonalToken'
    | 'findOrgToken'
    | 'listPersonalTokens'
    | 'listOrgTokens'
    | 'revokePersonalToken'
    | 'revokeOrgToken'
> {
    return {
        seedAccessToken(orgId, kind, options = {}) {
            const token = `${kind === 'personal' ? 'fat_' : 'oat_'}seed-${state.accessTokenRows.length + 1}`;
            state.accessTokenRows.push({
                orgId,
                id: tokenIdOf(state.accessTokenRows.length + 1),
                kind,
                userId: options.userId ?? null,
                createdBy: options.createdBy ?? null,
                label: options.label ?? `${kind} token`,
                hash: keyOf(hashToken(token)),
                createdAt: STAMP,
                lastUsedAt: null,
                revokedAt: null,
            });
            return token;
        },

        accessTokens: () =>
            state.accessTokenRows.map((t) => ({
                orgId: t.orgId,
                id: t.id,
                kind: t.kind,
                userId: t.userId,
                label: t.label,
                hashHex: t.hash,
                revoked: t.revokedAt !== null,
            })),

        async createAccessToken(input) {
            const row: AccessTokenRow = {
                orgId: input.orgId,
                id: tokenIdOf(state.accessTokenRows.length + 1),
                kind: input.kind,
                userId: input.userId,
                createdBy: input.createdBy,
                label: input.label,
                hash: keyOf(input.tokenHash),
                createdAt: nowIso(),
                lastUsedAt: null,
                revokedAt: null,
            };
            state.accessTokenRows.push(row);
            return { id: row.id };
        },

        async findPersonalToken(tokenHash) {
            const row = findLiveToken(state, tokenHash, 'personal');
            if (!row || row.userId === null) return null;
            touch(row);
            const caller = memberOf(state, row.userId, row.orgId);
            return caller && { ...caller, accessTokenId: row.id };
        },

        async findOrgToken(tokenHash): Promise<OrgTokenIdentity | null> {
            const row = findLiveToken(state, tokenHash, 'org');
            if (!row) return null;
            touch(row);
            return { orgId: row.orgId, id: row.id, label: row.label };
        },

        async listPersonalTokens(orgId, userId) {
            return state.accessTokenRows
                .filter((t) => t.orgId === orgId && t.kind === 'personal' && t.userId === userId)
                .map(viewToken);
        },

        async listOrgTokens(orgId) {
            return state.accessTokenRows.filter((t) => t.orgId === orgId && t.kind === 'org').map(viewToken);
        },

        async revokePersonalToken(orgId, userId, id) {
            const row = state.accessTokenRows.find(
                (t) =>
                    t.orgId === orgId &&
                    t.userId === userId &&
                    t.id === id &&
                    t.kind === 'personal' &&
                    t.revokedAt === null
            );
            if (!row) return 'missing';
            row.revokedAt = nowIso();
            return 'revoked';
        },

        async revokeOrgToken(orgId, id) {
            const row = state.accessTokenRows.find(
                (t) => t.orgId === orgId && t.id === id && t.kind === 'org' && t.revokedAt === null
            );
            if (!row) return 'missing';
            row.revokedAt = nowIso();
            return 'revoked';
        },
    };
}

function agentTokenMethods(
    state: AuthState
): Pick<
    MemoryAuthStore,
    'seedAgentToken' | 'agentTokens' | 'createAgentToken' | 'findAgentToken' | 'listAgentTokens' | 'revokeAgentToken'
> {
    const viewOf = (t: AgentTokenRow): AgentTokenView => ({
        id: t.id,
        agentId: t.agentId,
        label: t.label,
        createdBy: t.createdBy,
        createdAt: t.createdAt,
        lastUsedAt: t.lastUsedAt,
        expiresAt: t.expiresAt?.toISOString() ?? null,
        revokedAt: t.revokedAt,
    });
    const nextId = () => tokenIdOf(state.agentTokenRows.length + 1);
    return {
        seedAgentToken(orgId, agentId, options = {}) {
            const token = `agt_seed-${state.agentTokenRows.length + 1}`;
            state.agentTokenRows.push({
                orgId,
                id: nextId(),
                agentId,
                label: options.label ?? 'agent token',
                createdBy: options.createdBy ?? null,
                hash: keyOf(hashToken(token)),
                createdAt: STAMP,
                lastUsedAt: null,
                expiresAt: options.expiresAt ?? null,
                revokedAt: options.revoked ? STAMP : null,
            });
            return token;
        },

        agentTokens: () =>
            state.agentTokenRows.map((t) => ({
                orgId: t.orgId,
                id: t.id,
                agentId: t.agentId,
                label: t.label,
                hashHex: t.hash,
                revoked: t.revokedAt !== null,
            })),

        async createAgentToken(input) {
            const row: AgentTokenRow = {
                orgId: input.orgId,
                id: nextId(),
                agentId: input.agentId,
                label: input.label,
                createdBy: input.createdBy,
                hash: keyOf(input.tokenHash),
                createdAt: nowIso(),
                lastUsedAt: null,
                expiresAt: input.expiresAt,
                revokedAt: null,
            };
            state.agentTokenRows.push(row);
            return { id: row.id, createdAt: row.createdAt };
        },

        async findAgentToken(tokenHash) {
            const row = state.agentTokenRows.find(
                (t) =>
                    t.hash === keyOf(tokenHash) &&
                    t.revokedAt === null &&
                    (t.expiresAt === null || t.expiresAt.getTime() > Date.now())
            );
            return row ? { orgId: row.orgId, id: row.id, agentId: row.agentId, label: row.label } : null;
        },

        async listAgentTokens(orgId, agentId) {
            return state.agentTokenRows.filter((t) => t.orgId === orgId && t.agentId === agentId).map(viewOf);
        },

        async revokeAgentToken(orgId, agentId, id) {
            const row = state.agentTokenRows.find(
                (t) => t.orgId === orgId && t.agentId === agentId && t.id === id && t.revokedAt === null
            );
            if (!row) return 'missing';
            row.revokedAt = nowIso();
            return 'revoked';
        },
    };
}

function pendingSignInMethods(
    state: AuthState
): Pick<
    MemoryAuthStore,
    | 'pendingSignIns'
    | 'expirePendingSignIns'
    | 'storedSelection'
    | 'createPendingSignIn'
    | 'findPendingSignIn'
    | 'deletePendingSignIn'
> {
    return {
        pendingSignIns: () =>
            state.pendingRows.map((r) => ({
                githubUserId: r.identity.githubUserId,
                installations: r.installations.map((i) => i.id),
                expiresAt: r.expiresAt,
            })),

        expirePendingSignIns: () => {
            for (const row of state.pendingRows) row.expiresAt = Date.now() - 1;
        },

        async storedSelection(githubUserId) {
            const user = state.users.find((u) => u.githubUserId === githubUserId);
            if (!user) return [];
            return state.members.filter((m) => m.userId === user.id).map((m) => m.orgId);
        },

        async createPendingSignIn(input) {
            // An opaque token like the session's; only its hash is kept, because a pending row
            // completes into a session — it is a bearer credential at rest.
            const token = mintToken();
            state.pendingRows.push({
                tokenHash: keyOf(hashToken(token)),
                identity: { ...input.identity },
                installations: input.installations.map((i) => ({ ...i })),
                returnTo: input.returnTo,
                orgPreference: input.orgPreference,
                expiresAt: input.expiresAt.getTime(),
            });
            return token;
        },

        async findPendingSignIn(tokenHash) {
            const row = state.pendingRows.find((r) => r.tokenHash === keyOf(tokenHash));
            if (!row) return null;
            // Expired rows are lazily spent here, mirroring the SQL store's delete-and-ignore.
            if (row.expiresAt <= Date.now()) {
                state.pendingRows.splice(state.pendingRows.indexOf(row), 1);
                return null;
            }
            const found: PendingSignIn = {
                identity: { ...row.identity },
                installations: row.installations.map((i) => ({ ...i })),
                returnTo: row.returnTo,
                orgPreference: row.orgPreference,
            };
            return found;
        },

        async deletePendingSignIn(tokenHash) {
            const index = state.pendingRows.findIndex((r) => r.tokenHash === keyOf(tokenHash));
            // The SQL claim carries `expires_at > now()` — an expired row answers unclaimed, not
            // spent-on-sight, here too.
            if (index === -1 || state.pendingRows[index]!.expiresAt <= Date.now()) return false;
            state.pendingRows.splice(index, 1);
            return true;
        },
    };
}

function trackedRepoMethods(
    state: AuthState
): Pick<MemoryAuthStore, 'trackedRepos' | 'replaceTrackedRepos' | 'failNextTrackedRepoWrite'> {
    return {
        async trackedRepos(orgId) {
            return state.trackedRepoRows.get(orgId) ?? [];
        },

        async replaceTrackedRepos(orgId, repos) {
            if (state.trackedRepoWritesUntilFailure !== null) {
                if (state.trackedRepoWritesUntilFailure === 0) {
                    state.trackedRepoWritesUntilFailure = null;
                    throw new Error('tracked_repo write failed');
                }
                state.trackedRepoWritesUntilFailure -= 1;
            }
            state.trackedRepoRows.set(orgId, [...repos]);
        },

        failNextTrackedRepoWrite: (afterWrites = 0) => {
            state.trackedRepoWritesUntilFailure = afterWrites;
        },
    };
}

function signInMethod(state: AuthState): Pick<MemoryAuthStore, 'signIn'> {
    return {
        async signIn(identity, orgId, installations) {
            const login = identity.login.toLowerCase();
            const stamp = new Date().toISOString();
            let user = state.users.find((u) => u.githubUserId === identity.githubUserId);
            if (user) {
                // A rename updates the label. It never creates a second account, and it never
                // detaches the membership already bound to this numeric id. Avatar and last sign-in
                // mirror the SQL upsert's `excluded.avatar_url` / `last_login_at = now()`.
                user.login = login;
                user.displayName = identity.displayName;
                user.avatarUrl = identity.avatarUrl;
                user.lastLoginAt = stamp;
            } else {
                user = {
                    id: userIdOf(state.nextId),
                    githubUserId: identity.githubUserId,
                    login,
                    displayName: identity.displayName,
                    avatarUrl: identity.avatarUrl,
                    createdAt: stamp,
                    lastLoginAt: stamp,
                };
                state.nextId += 1;
                state.users.push(user);
            }

            // One installation = one organization: every reported installation gets an org row and
            // a membership for this account (label re-derived, first claim stamped).
            for (const install of installations) {
                // The SQL store upserts `name = excluded.name, installation_id = excluded...` on
                // every sign-in — a renamed installation relabels the org here the same way.
                ensureOrg(state, install.id, install.name, install.id);
                const org = state.orgs.get(install.id)!;
                org.name = install.name;
                org.installationId = install.id;
                const existing = state.members.find((m) => m.orgId === install.id && m.userId === user!.id);
                if (existing) {
                    existing.login = login;
                } else {
                    state.members.push({
                        orgId: install.id,
                        login,
                        userId: user.id,
                        role: 'member',
                        invitedAt: stamp,
                        claimedAt: stamp,
                    });
                }
            }

            // The admin bootstrap (issue 410), the same rule the SQL store runs beside its
            // membership upsert: an org with no admin promotes this account's membership — its
            // FIRST member is its admin, per organization, and a re-sign-in changes nothing.
            // Accepted race, stated here as the SQL comment states it: two accounts signing into
            // the same empty org concurrently can both land admin; an org whose last admin is
            // swept re-promotes at the next sign-in.
            for (const install of installations) {
                const member = state.members.find((m) => m.orgId === install.id && m.userId === user.id);
                if (
                    member &&
                    member.role === 'member' &&
                    !state.members.some((m) => m.orgId === install.id && m.role === 'admin')
                ) {
                    member.role = 'admin';
                }
            }

            // The propagation half: memberships of ANY org GitHub does not report are gone, and
            // with them this account's reach into those orgs — legacy (pre-#99) orgs included,
            // since no installation will ever report them.
            const reported = new Set(installations.map((i) => i.id));
            for (let i = state.members.length - 1; i >= 0; i -= 1) {
                const member = state.members[i]!;
                if (member.userId !== user.id) continue;
                if (!reported.has(member.orgId)) state.members.splice(i, 1);
            }

            const caller = memberOf(state, user.id, orgId);
            if (!caller) throw new Error(`sign-in resolved no membership of "${orgId}" for this account`);
            return caller;
        },
    };
}

function inviteMethods(state: ReturnType<typeof createAuthState>): InviteStore {
    const invites: { token: string; expiresAt: Date; githubUserId: number | null }[] = [];
    return {
        async createInvite(token, _createdBy, expiresAt) {
            invites.push({ token, expiresAt, githubUserId: null });
        },
        async admitSignUp({ githubUserId, installationIds, invite }) {
            if (state.users.some((u) => u.githubUserId === githubUserId)) return true;
            if (state.members.some((m) => installationIds.includes(m.orgId))) return true;
            if (invites.some((i) => i.githubUserId === githubUserId)) return true;
            const free = invites.find((i) => i.token === invite && i.githubUserId === null && i.expiresAt > new Date());
            if (free) free.githubUserId = githubUserId;
            return free !== undefined;
        },
    };
}

export function memoryAuthStore(): MemoryAuthStore {
    const state = createAuthState();
    return {
        ...membershipMethods(state),
        async memberCaller(orgId, userId) {
            return memberOf(state, userId, orgId);
        },
        ...removalMethods(state),
        ...sessionMethods(state),
        ...accessTokenMethods(state),
        ...agentTokenMethods(state),
        ...pendingSignInMethods(state),
        ...trackedRepoMethods(state),
        ...signInMethod(state),
        ...inviteMethods(state),
        // The offline store keeps no audit log: the export reads as empty (server/test-db/audit-log.test.ts has it).
        async *auditEvents() {
            yield* [];
        },
        // Nor any organization status: the operator surface is the database's (server/test-db/operator-routes.test.ts).
        async listOrganizations() {
            return [];
        },
        async describeOrganization() {
            return null;
        },
        async setOrgStatus() {
            return { outcome: 'missing' as const };
        },
        async setInstallationStatus() {
            return { outcome: 'missing' as const };
        },
        async requestOrgDelete() {
            return { outcome: 'missing' as const };
        },
    };
}
