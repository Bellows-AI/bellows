import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { LOCAL_ORG_ID } from '../src/identifiers.js';
import { createOrgRegistry } from '../src/orgs.js';
import { createReferenceSecretStore, createReferenceState } from './secrets-reference-store.js';
import { testConfig } from './helpers-config.js';

/**
 * The composition files (`main.ts`, `orgs.ts`) wire areas; they construct none of an area's stores themselves.
 * A store constructor reaches them only through `server/src/areas/`, so adding a store to one area edits that
 * area's files plus one line of the composition list.
 */

const { importEdges } = (await import(new URL('../../scripts/import-edges.mjs', import.meta.url).href)) as {
    importEdges: (path: string, text: string) => { specifier: string; typeOnly: boolean }[];
};

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** The value imports each composition file may keep: the areas, and infrastructure no area owns. */
const INFRASTRUCTURE: Record<string, RegExp[]> = {
    'orgs.ts': [
        /^@factory-ai\/core$/,
        /^\.\/areas\//,
        /^\.\/db\/(org-sql|org-retention|stored-repos|tracked-repos)\.js$/,
        /^\.\/github\/(app-client|app-token|pat-token|repo-source)\.js$/,
        /^\.\/(log|stats-service)\.js$/,
        /^\.\/telemetry\/(postgres-client|fixture-client)\.js$/,
        /^\.\/workspace\/(bellows-plan|local-origin-plan)\.js$/,
    ],
    'main.ts': [
        /^\.\/agent-replies\/delivery-loop\.js$/,
        /^\.\/agents\/comment-trigger\.js$/,
        /^\.\/routes\/agent-invoke\.js$/,
        /^\.\/areas\//,
        /^\.\/(app|batch-loops|config|identifiers|log|metrics|orgs|shutdown)\.js$/,
        /^\.\/auth\/(github|oauth-sweep|membership-guard|driver-credentials|org-key)\.js$/,
        /^\.\/artifacts\/(backend|fs-store)\.js$/,
        /^\.\/attachments\/attachment-collector\.js$/,
        /^\.\/commerce\/commerce-loop\.js$/,
        /^\.\/db\/(pool|migrate|org-purge|org-retention|executor-provider-migration)\.js$/,
        /^\.\/db\/jobs\/job-store-admission\.js$/,
        /^\.\/github\/(app-token|git-identity|pat-token)\.js$/,
        /^\.\/integrations\//,
        /^\.\/notifications\/(delivery-loop|registry)\.js$/,
        /^\.\/orchestration\/wake-loop\.js$/,
        /^\.\/provider-keys\/verify\.js$/,
        /^\.\/secrets\/(secret-backend|secret-collector)\.js$/,
        /^\.\/skills\/skill-collector\.js$/,
        /^\.\/telemetry\/org-backfill\.js$/,
    ],
};

function valueImports(file: string): string[] {
    return importEdges(file, readFileSync(resolve(SRC, file), 'utf8'))
        .filter((edge) => !edge.typeOnly)
        .map((edge) => edge.specifier);
}

describe('composition files', () => {
    for (const [file, allowed] of Object.entries(INFRASTRUCTURE)) {
        it(`${file} value-imports no per-area store constructor, only areas/* wiring and infrastructure`, () => {
            const stray = valueImports(file).filter((spec) => !allowed.some((rule) => rule.test(spec)));
            expect(stray).toEqual([]);
        });
    }
});

describe('OrgRuntime', () => {
    it('keeps every key it carries today', async () => {
        const rows = [{ id: LOCAL_ORG_ID, name: LOCAL_ORG_ID, installation_id: null }];
        const sql = (() => Promise.resolve(rows)) as unknown as postgres.Sql;
        const secrets = createReferenceSecretStore({ state: createReferenceState(), clock: { now: () => Date.now() } });
        const registry = createOrgRegistry({
            sql,
            ready: Promise.resolve(),
            config: testConfig(),
            withStores: true,
            secrets,
            secretLog: () => {},
        });

        const runtime = await registry.for(LOCAL_ORG_ID);

        // One-way: a new key may join, none may leave.
        expect(Object.keys(runtime ?? {})).toEqual(expect.arrayContaining(KEYS_TODAY));
    });
});

const KEYS_TODAY = [
    'artifacts',
    'attachments',
    'batchMerger',
    'batchObserver',
    'batches',
    'commerce',
    'connectionGrants',
    'connections',
    'envVars',
    'githubToken',
    'jobs',
    'modelRequired',
    'providerSetup',
    'notificationOutbox',
    'notificationSubscriptions',
    'orgExport',
    'orgId',
    'prFollower',
    'providerConnections',
    'prs',
    'repos',
    'retention',
    'service',
    'skills',
    'telemetry',
    'userExecutors',
    'workflows',
];
