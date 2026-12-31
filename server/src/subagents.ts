import { ERROR_CODES, type ErrorCode, type SubagentDefinition } from '@factory-ai/core/contract';
import type { RepoSubagentRead } from './github/subagent-read.js';

/** The org's subagent read (`OrgRuntime.repoSubagents`): rejects when the read did not confirm. */
export type RepoSubagentReader = (
    repo: string,
    branch: string | null,
    signal?: AbortSignal
) => Promise<RepoSubagentRead>;

export interface SubagentEntry extends SubagentDefinition {
    readonly source: 'repo';
    readonly path: string;
    /** The commit it was read at. */
    readonly revision: string;
}

export interface SubagentCatalog {
    readonly entries: readonly SubagentEntry[];
    readonly revision: string;
    readonly unreadable: readonly string[];
    readonly complete: boolean;
}

/** The subagents a run on `repo` may work as. A read that did not confirm throws, never "none". */
export async function subagentCatalog(request: {
    read: RepoSubagentReader | undefined;
    repo: string;
    branch: string | null;
    signal?: AbortSignal;
}): Promise<SubagentCatalog> {
    if (!request.read) throw new Error('this board cannot read repositories');
    const { subagents, ...read } = await request.read(request.repo, request.branch, request.signal);
    return {
        ...read,
        entries: subagents.map((subagent) => ({ ...subagent, source: 'repo', revision: read.revision })),
    };
}

export type FoundSubagent =
    | { ok: true; entry: SubagentEntry }
    | { ok: false; status: 404 | 503; code: ErrorCode; message: string };

/** One by name. Absent is said only of a complete listing: a cut one, or an unreadable file, proves nothing. */
export function findSubagent(catalog: SubagentCatalog, name: string): FoundSubagent {
    const entry = catalog.entries.find((candidate) => candidate.name === name);
    if (entry) return { ok: true, entry };
    if (catalog.complete) {
        const message = `No subagent "${name}" at commit ${catalog.revision}`;
        return { ok: false, status: 404, code: ERROR_CODES.UNKNOWN_SUBAGENT, message };
    }
    const why = catalog.unreadable.length > 0 ? `not usable: ${catalog.unreadable.join(', ')}` : 'the listing was cut';
    const message = `Subagent "${name}" could not be confirmed at commit ${catalog.revision} (${why})`;
    return { ok: false, status: 503, code: ERROR_CODES.UNAVAILABLE, message };
}
