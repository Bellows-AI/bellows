import { parseSubagent, type SubagentDefinition } from '@factory-ai/core/contract';
import { READ_BINDING, READ_NOT_FOUND } from '@factory-ai/core/pr';
import { GitHubReadError } from './pr-read.js';
import { CONTENTS_LISTING_LIMIT, type ReadContext, type SignalApiCall, tipOf, withinDeadline } from './skill-read.js';

export interface RepoSubagent extends SubagentDefinition {
    readonly path: string;
}

export interface RepoSubagentRead {
    /** The commit the files were read at. */
    readonly revision: string;
    readonly subagents: readonly RepoSubagent[];
    /** Files that are malformed, too large or repeat a name: named, never silently dropped. */
    readonly unreadable: readonly string[];
    /** False when the listing was cut or a file was unreadable: a name missing from `subagents` is then not known to be absent. */
    readonly complete: boolean;
}

export const MAX_REPO_SUBAGENTS = 50;
export const MAX_SUBAGENT_BYTES = 65_536;
const OPENCODE_DIR = '.opencode';
/** OpenCode reads both; the first wins a repeated name. */
const FOLDERS: readonly string[] = ['agents', 'agent'];
/** Every type GitHub documents: an entry of another one is not understood, so it proves nothing. */
const CONTENTS_TYPES: readonly string[] = ['dir', 'file', 'symlink', 'submodule'];
const TREE_TYPES: readonly string[] = ['blob', 'tree', 'commit'];
const typeIn = (types: readonly string[], value: unknown): value is string =>
    typeof value === 'string' && types.includes(value);
const SYMLINK_MODE = '120000';
const MARKDOWN = '.md';
const CONCURRENCY = 5;
const CACHE_LIMIT = 200;

/** Files are immutable per commit, so an answer keyed by repo and sha never goes stale. */
const cache = new Map<string, Omit<RepoSubagentRead, 'revision'>>();

interface Folder {
    readonly name: string;
    readonly sha: string;
}
interface File {
    readonly path: string;
    readonly name: string;
    readonly sha: string;
    readonly size: number;
}

/** The agent folders of `.opencode`, in precedence order. Only a 404 on `.opencode` means there are none. */
async function foldersOf(ctx: ReadContext, revision: string): Promise<{ folders: Folder[]; complete: boolean }> {
    let body: unknown;
    try {
        body = await ctx.call(`/repos/${ctx.repo}/contents/${OPENCODE_DIR}?ref=${revision}`, ctx.signal);
    } catch (e) {
        if (e instanceof GitHubReadError && e.kind === READ_NOT_FOUND) return { folders: [], complete: true };
        throw e;
    }
    if (!Array.isArray(body)) throw new GitHubReadError(`${OPENCODE_DIR} is not a directory`, READ_BINDING);
    const entries = body.map(
        (entry: { type?: unknown; name?: unknown; sha?: unknown } | null): Folder & { type: string } => {
            if (
                !typeIn(CONTENTS_TYPES, entry?.type) ||
                typeof entry?.name !== 'string' ||
                typeof entry?.sha !== 'string'
            ) {
                throw new GitHubReadError(`${OPENCODE_DIR} has a malformed entry`, READ_BINDING);
            }
            return { type: entry.type, name: entry.name, sha: entry.sha };
        }
    );
    return {
        folders: FOLDERS.flatMap((name) => entries.filter((entry) => entry.type === 'dir' && entry.name === name)),
        // The contents API cuts a listing at its limit without saying so.
        complete: entries.length < CONTENTS_LISTING_LIMIT,
    };
}

async function filesOf(ctx: ReadContext, folder: Folder): Promise<{ files: File[]; complete: boolean }> {
    const body = (await ctx.call(`/repos/${ctx.repo}/git/trees/${folder.sha}?recursive=1`, ctx.signal)) as {
        tree?: ({ type?: unknown; mode?: unknown; path?: unknown; sha?: unknown; size?: unknown } | null)[];
        truncated?: boolean;
    } | null;
    if (!Array.isArray(body?.tree) || typeof body.truncated !== 'boolean') {
        throw new GitHubReadError(`${OPENCODE_DIR}/${folder.name} is not a tree`, READ_BINDING);
    }
    const files = body.tree.flatMap((entry): File[] => {
        if (!typeIn(TREE_TYPES, entry?.type) || typeof entry?.path !== 'string' || typeof entry?.sha !== 'string') {
            throw new GitHubReadError(`${OPENCODE_DIR}/${folder.name} has a malformed entry`, READ_BINDING);
        }
        if (entry.type !== 'blob' || entry.mode === SYMLINK_MODE || !entry.path.endsWith(MARKDOWN)) return [];
        if (typeof entry.size !== 'number') {
            throw new GitHubReadError(`${OPENCODE_DIR}/${folder.name}/${entry.path} has no size`, READ_BINDING);
        }
        const path = `${OPENCODE_DIR}/${folder.name}/${entry.path}`;
        return [{ path, name: entry.path.slice(0, -MARKDOWN.length), sha: entry.sha, size: entry.size }];
    });
    return { files, complete: !body.truncated };
}

async function textOf(ctx: ReadContext, file: File): Promise<string> {
    const body = (await ctx.call(`/repos/${ctx.repo}/git/blobs/${file.sha}`, ctx.signal)) as {
        encoding?: string;
        content?: string;
    } | null;
    if (body?.encoding !== 'base64' || typeof body.content !== 'string') {
        throw new GitHubReadError(`${file.path} did not answer its content`, READ_BINDING);
    }
    return Buffer.from(body.content, 'base64').toString('utf8');
}

async function readAll(ctx: ReadContext, revision: string): Promise<Omit<RepoSubagentRead, 'revision'>> {
    const { folders, complete } = await foldersOf(ctx, revision);
    const listings = await Promise.all(folders.map((folder) => filesOf(ctx, folder)));
    const all = listings.flatMap((listing) => listing.files);
    const files = all.slice(0, MAX_REPO_SUBAGENTS);
    const texts: (string | null)[] = files.map(() => null);
    const queue = files.map((file, index) => ({ file, index })).filter(({ file }) => file.size <= MAX_SUBAGENT_BYTES);
    const worker = async () => {
        for (let item = queue.shift(); item; item = queue.shift()) texts[item.index] = await textOf(ctx, item.file);
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));

    const subagents = new Map<string, RepoSubagent>();
    const unreadable: string[] = [];
    files.forEach((file, index) => {
        const text = texts[index];
        const parsed = typeof text === 'string' ? parseSubagent(text, file.name) : null;
        if (parsed?.ok && !subagents.has(parsed.subagent.name)) {
            subagents.set(parsed.subagent.name, { ...parsed.subagent, path: file.path });
        } else if (parsed === null || parsed.ok || parsed.reason === 'malformed') {
            unreadable.push(file.path);
        }
    });
    return {
        subagents: [...subagents.values()],
        unreadable,
        // A file that could not be used may declare any name, so a missing name is then not proven absent.
        complete:
            complete &&
            unreadable.length === 0 &&
            all.length <= MAX_REPO_SUBAGENTS &&
            listings.every((listing) => listing.complete),
    };
}

/**
 * The subagents a repository keeps at the tip of `branch` (the default branch when null). Resolves only for a
 * confirmed answer: a failed, forbidden, malformed or timed-out read of any part throws.
 */
export async function readRepoSubagents(
    call: SignalApiCall,
    repo: string,
    branch: string | null,
    options: { readonly signal?: AbortSignal; readonly deadlineMs?: number } = {}
): Promise<RepoSubagentRead> {
    return withinDeadline(options, async (signal) => {
        const ctx = { call, repo, signal };
        const revision = await tipOf(ctx, branch);
        const key = `${repo}@${revision}`;
        const hit = cache.get(key);
        if (hit) return { revision, ...hit };
        const read = await readAll(ctx, revision);
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
        cache.set(key, read);
        return { revision, ...read };
    });
}
