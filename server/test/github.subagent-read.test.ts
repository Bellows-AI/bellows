import { READ_FORBIDDEN, READ_NOT_FOUND } from '@factory-ai/core/pr';
import { describe, expect, it } from 'vitest';
import { GitHubReadError } from '../src/github/pr-read.js';
import { CONTENTS_LISTING_LIMIT } from '../src/github/skill-read.js';
import { MAX_SUBAGENT_BYTES, readRepoSubagents } from '../src/github/subagent-read.js';

let counter = 0;
/** A repo name no other test shares, so the commit-keyed cache never crosses tests. */
const freshRepo = () => {
    counter += 1;
    return `acme/subagents-${counter}`;
};
const markdown = (prompt: string, head = 'mode: subagent') => `---\n${head}\n---\n${prompt}\n`;
const blob = (path: string, sha: string, over: object = {}) => ({
    type: 'blob',
    mode: '100644',
    path,
    sha,
    size: 80,
    ...over,
});
const tree = (entries: unknown[], truncated = false) => ({ tree: entries, truncated });
const AGENTS = { type: 'dir', name: 'agents', sha: 't1' };
const AGENT = { type: 'dir', name: 'agent', sha: 't2' };

/** A repository at commit `c1`: answers by path below the repo, an Error is thrown, a missing path is a 404. */
function repository(answers: Record<string, unknown>, blobs: Record<string, string> = {}) {
    const repo = freshRepo();
    const paths: string[] = [];
    const call = async (path: string): Promise<unknown> => {
        paths.push(path);
        const rest = (path.split('?')[0] as string).slice(`/repos/${repo}/`.length);
        if (rest === 'commits/main') return { sha: 'c1' };
        const text = blobs[rest.slice('git/blobs/'.length)];
        if (rest.startsWith('git/blobs/') && text !== undefined) {
            return { encoding: 'base64', content: Buffer.from(text).toString('base64') };
        }
        const answer = answers[rest];
        if (answer === undefined) throw new GitHubReadError(`no stub for ${path}`, READ_NOT_FOUND);
        if (answer instanceof Error) throw answer;
        return answer;
    };
    return { paths, read: () => readRepoSubagents(call, repo, 'main') };
}

describe('readRepoSubagents', () => {
    it('lists the subagents of both folders at the tip commit, and keeps them per commit', async () => {
        const { read, paths } = repository(
            {
                'contents/.opencode': [AGENT, AGENTS, { type: 'file', name: 'opencode.json', sha: 'f1' }],
                'git/trees/t1': tree([blob('reviewer.md', 'b1'), blob('notes.txt', 'b9')]),
                'git/trees/t2': tree([
                    { type: 'tree', mode: '040000', path: 'team', sha: 't3' },
                    blob('team/fixer.md', 'b2'),
                ]),
            },
            { b1: markdown('Look.'), b2: markdown('Fix.') }
        );
        const first = await read();
        expect(first).toMatchObject({ revision: 'c1', unreadable: [], complete: true });
        expect(first.subagents.map(({ name, path, prompt }) => [name, path, prompt])).toEqual([
            ['reviewer', '.opencode/agents/reviewer.md', 'Look.'],
            ['team/fixer', '.opencode/agent/team/fixer.md', 'Fix.'],
        ]);
        const before = paths.length;
        expect(await read()).toEqual(first);
        expect(paths.slice(before).map((path) => path.split('/').slice(4).join('/'))).toEqual(['commits/main']);
    });

    it('answers no subagents only for a 404 on .opencode', async () => {
        expect(await repository({}).read()).toEqual({ revision: 'c1', subagents: [], unreadable: [], complete: true });
    });

    it('rejects a read that did not confirm', async () => {
        const listed = { 'contents/.opencode': [AGENTS] };
        const unconfirmed: Record<string, Record<string, unknown>> = {
            'a forbidden folder': { 'contents/.opencode': new GitHubReadError('forbidden', READ_FORBIDDEN) },
            'a listing that is no array': { 'contents/.opencode': { message: 'odd' } },
            'a folder entry without a type': { 'contents/.opencode': [{ name: 'agents' }] },
            'a folder entry of an unknown type': { 'contents/.opencode': [{ ...AGENTS, type: 'odd' }] },
            'a tree entry of an unknown type': {
                ...listed,
                'git/trees/t1': tree([blob('a.md', 'b1', { type: 'odd' })]),
            },
            'a tree that is gone': listed,
            'a tree without its cut mark': { ...listed, 'git/trees/t1': { tree: [] } },
            'a tree entry without a path': { ...listed, 'git/trees/t1': tree([{ type: 'blob' }]) },
            'a file that is gone': { ...listed, 'git/trees/t1': tree([blob('a.md', 'gone')]) },
        };
        for (const [what, answers] of Object.entries(unconfirmed)) {
            await expect(repository(answers).read(), what).rejects.toBeInstanceOf(GitHubReadError);
        }
    });

    it('names the files it could not use and says when the listing was cut', async () => {
        const files = [
            blob('ok.md', 'b1'),
            blob('broken.md', 'b2'),
            blob('large.md', 'b3', { size: MAX_SUBAGENT_BYTES + 1 }),
            blob('link.md', 'b4', { mode: '120000' }),
            blob('twin.md', 'b5'),
        ];
        const blobs = { b1: markdown('Look.'), b2: 'no frontmatter', b5: markdown('Again.', 'name: ok') };
        const skipped = await repository({ 'contents/.opencode': [AGENTS], 'git/trees/t1': tree(files) }, blobs).read();
        expect(skipped.subagents.map((subagent) => subagent.name)).toEqual(['ok']);
        expect(skipped.unreadable).toEqual(
            ['broken.md', 'large.md', 'twin.md'].map((name) => `.opencode/agents/${name}`)
        );
        expect(skipped.complete).toBe(false);

        const one = [blob('ok.md', 'b1')];
        const cutTree = await repository(
            { 'contents/.opencode': [AGENTS], 'git/trees/t1': tree(one, true) },
            blobs
        ).read();
        expect(cutTree).toMatchObject({ unreadable: [], complete: false });
        const many = Array.from({ length: CONTENTS_LISTING_LIMIT }, (_, n) => ({
            type: 'file',
            name: `f${n}`,
            sha: 'f',
        }));
        expect(await repository({ 'contents/.opencode': many }).read()).toMatchObject({
            subagents: [],
            complete: false,
        });
    });
});
