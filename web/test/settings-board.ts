import { ADMIN_ROLE, CLAUDE_CODE, type DeploymentMode, type Role } from '@factory-ai/core/contract';
import type { ProviderConnectionMeta, ProviderConnectionModels } from '@factory-ai/core/contract';
import type { ConnectionView } from '../src/api/connections.js';
import type { OrgExecutorFull, OrgExecutorInput } from '../src/api/orgExecutors.js';
import type { SubscriptionScope, SubscriptionView } from '../src/api/notificationSubscriptions.js';
import type { InstallationRepo } from '../src/api/useRepos.js';
import type { Session } from '../src/api/useSession.js';
import type { RunnerClassOption, WorkspaceExecutorFull, WorkspacePayload } from '../src/api/useWorkspace.js';
import type { FetchCall, FetchHandler, FetchReply } from './dom.js';

/**
 * A stateful stand-in for the board's settings routes, for the `*.dom.test.tsx` suites that mount
 * a settings page through the real route table. Writes change the state the next read answers,
 * the way the server's own rows do; anything a test needs to refuse goes through `override`.
 */

export interface SettingsBoard {
    role: Role;
    installationRepos: InstallationRepo[];
    /** Rows per `GET /api/repos` page. */
    repoPageSize: number;
    executors: WorkspaceExecutorFull[];
    orgExecutors: (OrgExecutorFull & { suspended: boolean })[];
    /** The member's configured default executor (by id, either scope), and the organization's; null is none. */
    myDefaultId: string | null;
    orgDefaultId: string | null;
    /** The runner classes the board declares, as `GET /api/workspace/executors` answers them. */
    runnerClasses: RunnerClassOption[];
    connections: ConnectionView[];
    /** The provider connections the caller may see, safe metadata only (`GET /api/provider-connections`). */
    providerConnections: ProviderConnectionMeta[];
    /** What `GET /api/provider-connections/:id/models` answers per connection; absent answers a listed catalog with no models. */
    connectionModels: Record<string, FetchReply>;
    /** The last key each connection was created or rotated with, so a test can see what a write carried. */
    connectionKeys: Record<string, string>;
    /** The notification subscriptions of each scope, and the channel kinds the board can send through. */
    subscriptions: Record<SubscriptionScope, SubscriptionView[]>;
    connectorKinds: string[];
    /** Whether `GET /api/integrations` reports Jira as configured on this deployment. */
    jiraConfigured: boolean;
    /** Whether `GET /api/integrations` reports Linear as configured on this deployment. */
    linearConfigured: boolean;
    /** `/api/auth/me`'s deployment mode. */
    deploymentMode: DeploymentMode;
    /** `/api/auth/me`'s subscriptionToken: whether the session org may configure a Claude subscription token. */
    subscriptionToken: boolean;
}

const AT = '2026-09-01T00:00:00.000Z';
let nextId = 0;
const id = () => `00000000-0000-4000-8000-${(++nextId).toString().padStart(12, '0')}`;

export function settingsBoard(overrides: Partial<SettingsBoard> = {}): SettingsBoard {
    return {
        role: ADMIN_ROLE,
        installationRepos: [],
        repoPageSize: 100,
        executors: [],
        orgExecutors: [],
        myDefaultId: null,
        orgDefaultId: null,
        runnerClasses: [],
        connections: [],
        providerConnections: [],
        connectionModels: {},
        connectionKeys: {},
        subscriptions: { org: [], workspace: [] },
        connectorKinds: ['discord'],
        jiraConfigured: true,
        linearConfigured: true,
        deploymentMode: 'self-hosted',
        subscriptionToken: true,
        ...overrides,
    };
}

/** A loaded workspace read with nothing configured: no executors of either scope. */
export const emptyWorkspace = (): { loading: false; data: WorkspacePayload } => ({
    loading: false,
    data: {
        executors: [],
        orgExecutors: [],
        defaultExecutor: null,
        defaults: { userExecutorId: null, orgExecutorId: null },
    },
});

export const installationRepo = (owner: string, name: string): InstallationRepo => ({
    owner,
    name,
    private: true,
    defaultBranch: null,
    pushedAt: AT,
});

export const personalExecutor = (name: string, config: object = {}): WorkspaceExecutorFull => ({
    id: id(),
    name,
    type: CLAUDE_CODE,
    config,
    gateFixRounds: 3,
    description: '',
    suspended: false,
    createdAt: AT,
});

export const orgExecutor = (name: string): SettingsBoard['orgExecutors'][number] => ({
    id: id(),
    name,
    type: CLAUDE_CODE,
    config: {},
    gateFixRounds: 3,
    description: '',
    runnerClass: null,
    createdAt: AT,
    updatedAt: AT,
    createdBy: null,
    suspended: false,
});

export const providerConnection = (
    name: string,
    overrides: Partial<ProviderConnectionMeta> = {}
): ProviderConnectionMeta => ({
    id: id(),
    name,
    provider: 'anthropic',
    scope: 'org',
    baseUrl: null,
    hasKey: true,
    cantRun: null,
    ...overrides,
});

export const listedModels = (...models: string[]): ProviderConnectionModels => ({ state: 'listed', models });

export const connection = (site: string, overrides: Partial<ConnectionView> = {}): ConnectionView => ({
    id: id(),
    provider: 'jira',
    site,
    account: 'stub-account-a@example.com',
    access: 'read',
    status: 'active',
    needsReconnect: false,
    createdAt: AT,
    ownership: 'personal',
    credential: 'oauth_grant',
    ...overrides,
});

/** The organization's service-account Jira connection, as an admin added it. */
export const orgConnection = (site: string, overrides: Partial<ConnectionView> = {}): ConnectionView =>
    connection(site, {
        ownership: 'organization',
        credential: 'service_account',
        account: 'svc-bot@example.com',
        createdBy: { login: 'admin-a', name: 'Admin A' },
        ...overrides,
    });

export const subscription = (overrides: Partial<SubscriptionView> = {}): SubscriptionView => ({
    id: id(),
    connectorKind: 'discord',
    connectorConfig: {},
    eventKinds: ['task.ready'],
    repos: [],
    enabled: true,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
});

function session(board: SettingsBoard): Session {
    return {
        authenticated: true,
        user: { id: 'u1', login: 'e2e-member', name: 'E2E Member', githubUserId: 1, avatarUrl: null },
        role: board.role,
        membership: { invitedAt: null, claimedAt: AT },
        setup: { completed: true, done: [], skipped: [] },
        account: { createdAt: AT, lastLoginAt: AT },
        organization: { id: 'org1', name: 'Bellows-AI' },
        organizations: [{ id: 'org1', name: 'Bellows-AI' }],
        mode: 'github',
        mcp: false,
        deploymentMode: board.deploymentMode,
        subscriptionToken: board.subscriptionToken,
        githubCredential: 'app',
    };
}

/** `unusable` for a configured default whose provider cannot run, as the poll words it. */
function unusableOf(board: SettingsBoard, row: { providerConnectionId?: string | null }) {
    const reason = board.providerConnections.find((c) => c.id === row.providerConnectionId)?.cantRun?.reason;
    return reason ? { unusable: `provider_${reason}` as const } : {};
}

/** The configured default (the member's, else the organization's), else the server's fallback: the first active personal profile, else the first active org one. */
function defaultExecutor(board: SettingsBoard) {
    for (const id of [board.myDefaultId, board.orgDefaultId]) {
        const personal = board.executors.find((row) => row.id === id);
        if (personal) return { scope: 'user' as const, name: personal.name, ...unusableOf(board, personal) };
        const org = board.orgExecutors.find((row) => row.id === id);
        if (org) return { scope: 'org' as const, name: org.name, ...unusableOf(board, org) };
    }
    const personal = board.executors.find((row) => !row.suspended);
    if (personal) return { scope: 'user' as const, name: personal.name };
    const org = board.orgExecutors.find((row) => !row.suspended);
    return org ? { scope: 'org' as const, name: org.name } : null;
}

/** The configured model the poll carries; null when the configuration names none. */
const modelOf = (config: object): string | null => {
    const { model } = config as { model?: unknown };
    return typeof model === 'string' ? model : null;
};

/** The safe connection fields a row carries when the caller may see its connection. */
function connectionFields(board: SettingsBoard, providerConnectionId: string | null | undefined) {
    const found = board.providerConnections.find((row) => row.id === providerConnectionId);
    return found
        ? {
              providerConnectionName: found.name,
              providerConnectionProvider: found.provider,
              providerConnectionScope: found.scope,
              cantRun: found.cantRun,
          }
        : {};
}

function workspace(board: SettingsBoard) {
    return {
        executors: board.executors.map(({ config, ...row }) => ({
            ...row,
            model: modelOf(config),
            ...connectionFields(board, row.providerConnectionId),
        })),
        orgExecutors: board.orgExecutors.map(
            ({ id, name, type, createdAt, suspended, runnerClass, providerConnectionId, config }) => ({
                id,
                model: modelOf(config),
                name,
                type,
                createdAt,
                suspended,
                runnerClass,
                orgDefault: board.orgDefaultId === id,
                ...(providerConnectionId === undefined ? {} : { providerConnectionId }),
                ...connectionFields(board, providerConnectionId),
            })
        ),
        defaultExecutor: defaultExecutor(board),
        defaults: { userExecutorId: board.myDefaultId, orgExecutorId: board.orgDefaultId },
    };
}

type ExecutorRow = {
    name: string;
    type: string;
    config: object;
    gateFixRounds: number;
    description: string;
    suspended?: boolean;
};

function routes(board: SettingsBoard, { method, url, body }: FetchCall): FetchReply | undefined {
    const path = url.split('?')[0] ?? url;
    const byId = (rows: { id: string }[]) => rows.findIndex((row) => path.includes(`/${row.id}`));
    if (method === 'GET' && path === '/api/auth/me') return session(board);
    if (method === 'GET' && path === '/api/env') return { org: [], workspace: [], repos: [] };
    if (method === 'GET' && path === '/api/repos') {
        const params = new URL(url, 'http://board.test').searchParams;
        const needle = (params.get('q') ?? '').toLowerCase();
        const matched = board.installationRepos.filter((r) => `${r.owner}/${r.name}`.toLowerCase().includes(needle));
        const start = Number(params.get('cursor') ?? '0');
        const end = start + board.repoPageSize;
        return {
            repos: matched.slice(start, end),
            cursor: end < matched.length ? String(end) : null,
            total: board.installationRepos.length,
            matched: matched.length,
            installation: { id: '1', account: 'Bellows-AI', repositorySelection: 'all' },
            meta: { fetchedAt: AT, error: null },
        };
    }
    if (method === 'GET' && path === '/api/workspace') return workspace(board);
    if (method === 'GET' && path === '/api/workspace/executors') {
        return { executors: board.executors, runnerClasses: board.runnerClasses };
    }
    if (method === 'PUT' && path === '/api/workspace/executors') {
        const rows = (body as { executors: ExecutorRow[] }).executors;
        board.executors = rows.map((row) => ({
            id: board.executors.find((old) => old.name === row.name)?.id ?? id(),
            createdAt: AT,
            ...row,
            suspended: row.suspended ?? false,
        }));
        return {};
    }
    if (path === '/api/workspace/executors/default') {
        board.myDefaultId = method === 'PUT' ? (body as { executorId: string }).executorId : null;
        return { status: 204 };
    }
    if (path === '/api/org/executors/default') {
        board.orgDefaultId = method === 'PUT' ? (body as { executorId: string }).executorId : null;
        return { status: 204 };
    }
    if (path.startsWith('/api/workspace/executors/')) {
        const index = byId(board.executors);
        if (index < 0) return { status: 404, body: { error: 'No such executor' } };
        if (method === 'DELETE') board.executors.splice(index, 1);
        else if (path.endsWith('/suspension')) {
            board.executors[index] = {
                ...board.executors[index]!,
                suspended: (body as { suspended: boolean }).suspended,
            };
        }
        return { status: 204 };
    }
    if (method === 'GET' && path === '/api/org/executors') return { executors: board.orgExecutors };
    if (method === 'POST' && path === '/api/org/executors') {
        board.orgExecutors.push({ ...orgExecutor(''), ...(body as OrgExecutorInput) });
        return { status: 201, body: {} };
    }
    if (path.startsWith('/api/org/executors/')) {
        const index = byId(board.orgExecutors);
        if (index < 0) return { status: 404, body: { error: 'No such executor' } };
        if (method === 'DELETE') board.orgExecutors.splice(index, 1);
        // The route's whole-entry edit: a body that leaves `runnerClass` out resets it to the default.
        else if (method === 'PUT') {
            const input = body as Partial<OrgExecutorInput>;
            board.orgExecutors[index] = {
                ...board.orgExecutors[index]!,
                ...input,
                runnerClass: input.runnerClass ?? null,
            };
        } else if (path.endsWith('/suspension')) {
            board.orgExecutors[index] = {
                ...board.orgExecutors[index]!,
                suspended: (body as { suspended: boolean }).suspended,
            };
        }
        return { status: 204 };
    }
    const provider = providerConnectionRoutes(board, method, path, body);
    if (provider !== undefined) return provider;
    if (method === 'GET' && path === '/api/integrations') {
        return {
            integrations: [
                { provider: 'jira', configured: board.jiraConfigured },
                { provider: 'linear', configured: board.linearConfigured },
            ],
        };
    }
    if (method === 'GET' && path === '/api/connections') return { connections: board.connections };
    if (method === 'DELETE' && path.startsWith('/api/connections/')) {
        board.connections = board.connections.filter((row) => !path.endsWith(`/${row.id}`));
        return { status: 204 };
    }
    return subscriptionRoutes(board, path, method, body);
}

const CONNECTION_PATH = /^\/api\/provider-connections(?:\/([^/]+)(\/models|\/deactivation|\/move-and-remove)?)?$/;

/** The provider connection routes: the safe list, the models read, and writes that change what the next read answers. */
function providerConnectionRoutes(
    board: SettingsBoard,
    method: string,
    path: string,
    body: unknown
): FetchReply | undefined {
    const match = CONNECTION_PATH.exec(path);
    if (!match) return undefined;
    const rowId = match[1];
    if (rowId === undefined) {
        if (method === 'GET') return { connections: board.providerConnections };
        const input = body as {
            scope: 'org' | 'personal';
            name: string;
            provider: ProviderConnectionMeta['provider'];
            key: string;
            baseUrl?: string;
        };
        const created = providerConnection(input.name, {
            scope: input.scope,
            provider: input.provider,
            baseUrl: input.baseUrl ?? null,
        });
        board.providerConnections.push(created);
        board.connectionKeys[created.id] = input.key;
        return { status: 201, body: created };
    }
    const index = board.providerConnections.findIndex((row) => row.id === rowId);
    if (index < 0) return { status: 404, body: { error: 'No such provider connection' } };
    if (match[2] === '/models') return board.connectionModels[rowId] ?? listedModels();
    if (match[2] === '/deactivation') {
        const current = board.providerConnections[index]!;
        board.providerConnections[index] = {
            ...current,
            cantRun: method === 'POST' ? { reason: 'deactivated' } : null,
        };
        return board.providerConnections[index];
    }
    if (match[2] === '/move-and-remove') {
        const { targetId } = body as { targetId: string };
        const moved: { name: string; scope: 'org' | 'personal' }[] = [];
        for (const row of [...board.executors, ...board.orgExecutors]) {
            if (row.providerConnectionId !== rowId) continue;
            row.providerConnectionId = targetId;
            moved.push({ name: row.name, scope: board.orgExecutors.includes(row as never) ? 'org' : 'personal' });
        }
        board.providerConnections.splice(index, 1);
        return { id: rowId, removed: true, targetId, moved, otherMoved: false };
    }
    if (method === 'PUT') {
        const { key, ...patch } = body as { name?: string; baseUrl?: string | null; key?: string };
        if (key !== undefined) board.connectionKeys[rowId] = key;
        board.providerConnections[index] = { ...board.providerConnections[index]!, ...patch };
        return board.providerConnections[index];
    }
    if (method === 'DELETE') {
        const users = [...board.executors, ...board.orgExecutors].filter((row) => row.providerConnectionId === rowId);
        if (users.length > 0) {
            return {
                status: 409,
                body: {
                    error: 'Executors still use this connection',
                    code: 'PROVIDER_CONNECTION_IN_USE',
                    executors: users.map((row) => ({
                        name: row.name,
                        scope: board.orgExecutors.includes(row as never) ? 'org' : 'personal',
                    })),
                    otherReferences: false,
                },
            };
        }
        board.providerConnections.splice(index, 1);
        return { id: rowId, removed: true };
    }
    return undefined;
}

const SUBSCRIPTION_PATH = /^\/api\/(org|workspace)\/notification-subscriptions(?:\/([^/]+)(\/test)?)?$/;

/** The org and personal subscription routes: a list that answers the board's rows, writes that change them. */
function subscriptionRoutes(board: SettingsBoard, path: string, method: string, body: unknown): FetchReply | undefined {
    const match = SUBSCRIPTION_PATH.exec(path);
    if (!match) return undefined;
    const scope = match[1] as SubscriptionScope;
    const rowId = match[2];
    const rows = board.subscriptions[scope];
    if (!rowId && method === 'GET') return { subscriptions: rows, connectorKinds: board.connectorKinds };
    if (!rowId && method === 'POST') {
        const { credential: _credential, ...fields } = body as Record<string, unknown>;
        const created = subscription(fields as Partial<SubscriptionView>);
        rows.push(created);
        return { status: 201, body: created };
    }
    const index = rows.findIndex((row) => row.id === rowId);
    if (index < 0) return { status: 404, body: { error: 'No such notification subscription' } };
    if (match[3] && method === 'POST') return { result: { status: 'delivered' } };
    if (method === 'PUT') {
        const { credential: _credential, ...fields } = body as Record<string, unknown>;
        rows[index] = { ...rows[index]!, ...(fields as Partial<SubscriptionView>) };
        return rows[index];
    }
    if (method === 'DELETE') rows.splice(index, 1);
    return { status: 204 };
}

/** The board as a `stubFetch` handler; `override` answers first, and `undefined` falls through. */
export const boardHandler =
    (board: SettingsBoard, override: FetchHandler = () => undefined): FetchHandler =>
    (call) =>
        override(call) ?? routes(board, call);
