import { modelKeyRequired } from '@factory-ai/core';
import type { AppConfig } from '../src/config.js';
import { LOCAL_ORG_ID } from '../src/identifiers.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import type { OrgRegistry, OrgRuntime } from '../src/orgs.js';
import { type RepoSource, staticRepoSource } from '../src/github/repo-source.js';
import { createStatsService } from '../src/stats-service.js';
import { testConfig } from './helpers-config.js';
import { stubTelemetryClient, type TelemetryStub } from './helpers-telemetry.js';

/**
 * A sparse stand-in for the one concern of the job store a route under test calls, handed to a
 * registry that holds the whole store. Only that concern's methods can be named (`Slice` is its
 * interface, e.g. `JobQuestionStore`); a method the route should not reach is simply absent.
 */
export function jobStoreSlice<Slice extends Partial<JobStore>>(stub: { [K in keyof Slice]?: unknown }): JobStore {
    return stub as unknown as JobStore;
}

/**
 * A registry that answers for EVERY org id with one runtime — the single-org shape most route
 * tests want. Tests that need a specific org to exist pass `orgsFor` here or use `harness`.
 */
export function staticRegistry(
    parts: {
        config?: AppConfig;
        repos?: RepoSource;
        telemetry?: TelemetryStub;
        service?: ReturnType<typeof createStatsService>;
        jobs?: OrgRuntime['jobs'];
        artifacts?: OrgRuntime['artifacts'];
        workflows?: OrgRuntime['workflows'];
        prs?: OrgRuntime['prs'];
        envVars?: OrgRuntime['envVars'];
        batches?: OrgRuntime['batches'];
        batchObserver?: OrgRuntime['batchObserver'];
        /** Present when the org's board can merge: its absence refuses an automerge plan at start. */
        batchMerger?: OrgRuntime['batchMerger'];
        /** Present when the org's board reads branches through an installation. */
        branchHead?: OrgRuntime['branchHead'];
        /** Present when the org's board lists branches through an installation. */
        listBranches?: OrgRuntime['listBranches'];
        /** Present when the org's board reads repo skills through an installation. */
        repoSkills?: OrgRuntime['repoSkills'];
        /** The org's own runtime store, when a test needs two orgs that do not share one. */
        batchesByOrg?: Readonly<Record<string, NonNullable<OrgRuntime['batches']>>>;
        connections?: OrgRuntime['connections'];
        /** Present when the org's board lists provider connections. */
        providerConnections?: OrgRuntime['providerConnections'];
        /** The org's installation mint, behind the runner GitHub credential route. */
        githubToken?: OrgRuntime['githubToken'];
        userExecutors?: OrgRuntime['userExecutors'];
        /** Present when the org's board applies the model setup command. */
        modelSetup?: OrgRuntime['modelSetup'];
        skills?: OrgRuntime['skills'];
        /** When set, `for()` answers null for every id not in it. */
        orgsFor?: readonly string[];
    } = {}
): OrgRegistry {
    const config = parts.config ?? testConfig();
    const telemetry = parts.telemetry ?? stubTelemetryClient();
    const repos = parts.repos ?? staticRepoSource([]);
    const runtime: OrgRuntime = {
        orgId: LOCAL_ORG_ID,
        repos,
        telemetry,
        service: parts.service ?? createStatsService({ config, repos, telemetry }),
        jobs: parts.jobs,
        artifacts: parts.artifacts,
        workflows: parts.workflows,
        prs: parts.prs,
        envVars: parts.envVars,
        modelRequired: modelKeyRequired(config.deploymentMode, config.platformModelProvided),
        batches: parts.batches,
        batchObserver: parts.batchObserver,
        batchMerger: parts.batchMerger,
        branchHead: parts.branchHead,
        listBranches: parts.listBranches,
        repoSkills: parts.repoSkills,
        connections: parts.connections,
        providerConnections: parts.providerConnections,
        githubToken: parts.githubToken,
        userExecutors: parts.userExecutors,
        modelSetup: parts.modelSetup,
        skills: parts.skills,
    };
    return {
        for: async (orgId) => {
            if (parts.orgsFor && !parts.orgsFor.includes(orgId)) return null;
            const batches = parts.batchesByOrg?.[orgId];
            return batches ? { ...runtime, orgId, batches } : runtime;
        },
        list: async () => [{ id: LOCAL_ORG_ID, name: LOCAL_ORG_ID, installationId: null }],
        warmAll: async () => {},
        reconcileBatches: async () => {},
        observeBatchPrs: async () => {},
        followPrs: async () => {},
    };
}
