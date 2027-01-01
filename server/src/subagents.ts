import {
    ERROR_CODES,
    type ErrorCode,
    parseSubagent,
    type SubagentDefinition,
    type SubagentSource,
} from '@factory-ai/core/contract';
import type { OrgSubagentRecord } from './db/org-subagent-store.js';
import type { RepoSubagentRead } from './github/subagent-read.js';
import type { OrgRuntime } from './orgs.js';

/** The org's subagent read (`OrgRuntime.repoSubagents`): rejects when the read did not confirm. */
export type RepoSubagentReader = (
    repo: string,
    branch: string | null,
    signal?: AbortSignal
) => Promise<RepoSubagentRead>;

export interface SubagentEntry extends SubagentDefinition {
    readonly source: SubagentSource;
    /** Its path in the repository; null for one of the organization. */
    readonly path: string | null;
    /** The commit it was read at, or `v<n>`, the organization's version. */
    readonly revision: string;
}

export interface SubagentCatalog {
    /** The repository's first; one of the organization is left out when the repository has its name. */
    readonly entries: readonly SubagentEntry[];
    /** The commit the repository was read at; null when no repository was named. */
    readonly revision: string | null;
    readonly unreadable: readonly string[];
    readonly complete: boolean;
}

/** The organization's subagents a task may use: the ones switched on whose stored file still parses. */
function offeredOf(records: readonly OrgSubagentRecord[]): SubagentEntry[] {
    return records.flatMap(({ enabled, content, name, version }): SubagentEntry[] => {
        const parsed = enabled ? parseSubagent(content, name) : null;
        return parsed?.ok ? [{ ...parsed.subagent, source: 'org', path: null, revision: `v${version}` }] : [];
    });
}

const NO_REPOSITORY = { subagents: [], unreadable: [], complete: true, revision: null } as const;

/**
 * The subagents a run on `repo` may work as: the repository's and the organization's; the organization's alone without a
 * repository. A read of either that did not confirm throws, never "none".
 */
export async function subagentCatalog(request: {
    runtime: Pick<OrgRuntime, 'repoSubagents' | 'orgSubagents'> | null;
    repo: string | null;
    branch: string | null;
    signal?: AbortSignal;
}): Promise<SubagentCatalog> {
    const { runtime, repo, branch, signal } = request;
    if (!runtime?.orgSubagents) throw new Error('this board stores no subagents');
    if (repo !== null && !runtime.repoSubagents) throw new Error('this board cannot read repositories');
    const [records, found] = await Promise.all([
        runtime.orgSubagents.list(),
        repo !== null && runtime.repoSubagents ? runtime.repoSubagents(repo, branch, signal) : NO_REPOSITORY,
    ]);
    const { subagents, revision, unreadable, complete } = found;
    const own = subagents.map(
        (subagent): SubagentEntry => ({ ...subagent, source: 'repo', revision: found.revision ?? '' })
    );
    const taken = new Set(own.map((entry) => entry.name));
    const entries = [...own, ...offeredOf(records).filter((entry) => !taken.has(entry.name))];
    return { entries, revision, unreadable, complete };
}

export type FoundSubagent =
    | { ok: true; entry: SubagentEntry }
    | { ok: false; status: 404 | 503; code: ErrorCode; message: string };

/**
 * One by name. When the repository's listing is not complete, only a subagent of the repository itself is certain: it may
 * keep one of the same name, which would win over the organization's.
 */
export function findSubagent(catalog: SubagentCatalog, name: string): FoundSubagent {
    const entry = catalog.entries.find((candidate) => candidate.name === name);
    if (entry && (catalog.complete || entry.source === 'repo')) return { ok: true, entry };
    const where = catalog.revision === null ? 'in the organization' : `at commit ${catalog.revision}`;
    if (catalog.complete) {
        const message = `No subagent "${name}" ${where}`;
        return { ok: false, status: 404, code: ERROR_CODES.UNKNOWN_SUBAGENT, message };
    }
    const why = catalog.unreadable.length > 0 ? `not usable: ${catalog.unreadable.join(', ')}` : 'the listing was cut';
    const message = `Subagent "${name}" could not be confirmed ${where} (${why})`;
    return { ok: false, status: 503, code: ERROR_CODES.UNAVAILABLE, message };
}
