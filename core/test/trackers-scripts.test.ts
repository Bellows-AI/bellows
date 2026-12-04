import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The dev-toolkit tracker backends (plugins/dev-toolkit/trackers): one detect.sh that routes an
 * issue argument to a backend, and per-backend fetch.sh / followup.sh pairs answering one contract
 * — the same tokens and one normalized JSON shape whatever tracker owns the issue. Run against
 * fake `gh` / `linear` binaries on a temp PATH that log their argv; jq is real, the host's logins
 * are never reached, and every scratch directory goes away in afterEach. The exit codes are the
 * contract: 2 usage, 3 confirmed not found, 4 tool missing or not logged in, 5 unreadable or
 * malformed — a failed read never becomes "not found", an empty answer or a written file.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TRACKERS = fileURLToPath(new URL('../../plugins/dev-toolkit/trackers/', import.meta.url));
const DETECT = join(TRACKERS, 'detect.sh');
const FIX = readFileSync(new URL('../../plugins/dev-toolkit/skills/fix/SKILL.md', import.meta.url), 'utf8');
const SPEC_FIX = readFileSync(new URL('../../plugins/dev-toolkit/skills/spec-fix/SKILL.md', import.meta.url), 'utf8');
const PLAN = readFileSync(
    new URL('../../plugins/dev-toolkit/skills/plan-linear-issue/SKILL.md', import.meta.url),
    'utf8'
);
const MARKER = '<!-- plan-linear-issue spec v1 -->';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'trackers-'));
    dirs.push(dir);
    return dir;
};

/** The host's jq, wherever the environment put it (the gate installs it into node_modules/.bin). */
let jq: string | undefined;
const requireJq = (): string => {
    if (jq === undefined) {
        const onPath = spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();
        const local = join(ROOT, 'node_modules', '.bin', 'jq');
        jq = onPath || (existsSync(local) ? local : '');
        if (!jq) throw new Error('no jq on PATH or node_modules/.bin — the tracker scripts need one');
    }
    return jq;
};

/** A bin directory holding symlinks to exactly the named host tools — nothing else is reachable. */
const bin = (names: string[]): string => {
    const dir = join(scratch(), 'bin');
    mkdirSync(dir);
    for (const name of names) {
        // jq may live only in node_modules/.bin (the gate installs it there): resolve it centrally.
        const found =
            name === 'jq'
                ? requireJq()
                : spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
        expect(found, `no ${name} on the host to run the trackers`).toBeTruthy();
        symlinkSync(found, join(dir, name));
    }
    return dir;
};

// The PATH is the bin dir ALONE: the host has a real gh (and everything else), so a bin dir that
// omits a tool must make that tool genuinely absent, and a fake must genuinely shadow the host.
const env = (path: string, vars: Record<string, string> = {}) => ({
    ...process.env,
    PATH: path,
    ...vars,
});
const run = (script: string, args: string[], vars: NodeJS.ProcessEnv) =>
    spawnSync('sh', [script, ...args], { env: vars, encoding: 'utf8' });

/** Installs the fake `linear` CLI: `auth whoami` answers TK_LINEAR_WHOAMI (default 0), `api` prints
 * TK_LINEAR_API — or TK_LINEAR_CURSOR once the call carries a cursor variable, or TK_LINEAR_MUTATE
 * for a mutation call — exits TK_LINEAR_API_EXIT, and logs every call to TK_LINEAR_LOG. */
const linearFake = (path: string) => {
    writeFileSync(
        join(path, 'linear'),
        [
            '#!/bin/sh',
            '[ "$1" = auth ] && [ "$2" = whoami ] && exit ${TK_LINEAR_WHOAMI:-0}',
            'if [ "$1" = api ]; then',
            '    echo "$*" >> "$TK_LINEAR_LOG"',
            '    case "$*" in',
            "    *'--variable cursor='*) printf '%s' \"$TK_LINEAR_CURSOR\" ;;",
            "    *'mutation('*) printf '%s' \"$TK_LINEAR_MUTATE\" ;;",
            '    *) printf \'%s\' "$TK_LINEAR_API" ;;',
            '    esac',
            '    exit ${TK_LINEAR_API_EXIT:-0}',
            'fi',
            'echo "fake linear: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** Installs the fake `gh`: `auth status` answers TK_GH_AUTH (default 0), `issue view` prints
 * TK_GH_VIEW and exits TK_GH_VIEW_EXIT, `issue create` prints TK_GH_CREATE and exits
 * TK_GH_CREATE_EXIT, and every call is logged to TK_GH_LOG. */
const ghFake = (path: string) => {
    writeFileSync(
        join(path, 'gh'),
        [
            '#!/bin/sh',
            'echo "$*" >> "$TK_GH_LOG"',
            'if [ "$1 $2" = "auth status" ]; then',
            '    exit ${TK_GH_AUTH:-0}',
            'fi',
            'if [ "$1 $2" = "issue view" ]; then',
            '    printf \'%s\' "$TK_GH_VIEW"',
            '    exit ${TK_GH_VIEW_EXIT:-0}',
            'fi',
            'if [ "$1 $2" = "issue create" ]; then',
            '    printf \'%s\' "$TK_GH_CREATE"',
            '    exit ${TK_GH_CREATE_EXIT:-0}',
            'fi',
            'echo "fake gh: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** A Linear `api` answer for the happy path: parent, two children in mixed states, labels, and two
 * comments arriving out of order (the fetch must sort them oldest first). */
const LINEAR_ISSUE = JSON.stringify({
    data: {
        issue: {
            identifier: 'ENG-12',
            title: 'Notes list returns 500 when a note has no title',
            description: '## Why\n\nThe list endpoint crashes on an empty note title.',
            url: 'https://linear.app/example/issue/eng-12/notes-list-returns-500',
            branchName: 'eng-12-notes-list-returns-500',
            state: { name: 'In Progress', type: 'started' },
            team: { key: 'ENG', name: 'Engineering' },
            labels: { nodes: [{ name: 'bug' }, { name: 'web' }] },
            parent: {
                identifier: 'ENG-9',
                title: 'Notes reliability',
                description: 'Make the notes area dependable.',
            },
            children: {
                nodes: [
                    { identifier: 'ENG-13', title: 'Add a regression test', state: { type: 'backlog' } },
                    { identifier: 'ENG-10', title: 'Ship the fix', state: { type: 'completed' } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
            comments: {
                nodes: [
                    { body: 'second', createdAt: '2026-02-02T10:00:00.000Z', user: { name: 'Second' } },
                    { body: 'first', createdAt: '2026-02-01T10:00:00.000Z', user: { name: 'First' } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
});

/** The same issue with one more comments page behind an endCursor, for the paging tests. */
const LINEAR_MORE_PAGES = JSON.stringify({
    data: {
        issue: {
            identifier: 'ENG-12',
            title: 'Notes list returns 500 when a note has no title',
            description: '## Why\n\nThe list endpoint crashes on an empty note title.',
            url: 'https://linear.app/example/issue/eng-12/notes-list-returns-500',
            branchName: 'eng-12-notes-list-returns-500',
            state: { name: 'In Progress', type: 'started' },
            team: { key: 'ENG', name: 'Engineering' },
            labels: { nodes: [] },
            parent: null,
            children: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
            comments: {
                nodes: [{ body: 'page 1', createdAt: '2026-02-01T10:00:00.000Z', user: { name: 'First' } }],
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
            },
        },
    },
});

const LINEAR_COMMENT_PAGE_2 = JSON.stringify({
    data: {
        issue: {
            comments: {
                nodes: [
                    { body: 'page 2a', createdAt: '2026-02-03T10:00:00.000Z', user: { name: 'Third' } },
                    { body: 'page 2b', createdAt: '2026-02-02T10:00:00.000Z', user: { name: 'Second' } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
});

const LINEAR_ENDLESS_PAGE = JSON.stringify({
    data: {
        issue: {
            comments: {
                nodes: [{ body: 'more', createdAt: '2026-03-01T10:00:00.000Z', user: { name: 'Nth' } }],
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
            },
        },
    },
});

/** Page 2 answers that ride GraphQL errors beside their nodes: a partial page is never a read. */
const LINEAR_PARTIAL_COMMENT_PAGE = JSON.stringify({
    data: {
        issue: {
            comments: {
                nodes: [{ body: 'page 2', createdAt: '2026-02-02T10:00:00.000Z', user: { name: 'Second' } }],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
    errors: [{ message: 'late' }],
});

/** An issue whose children have a second page, for the children-paging tests. */
const LINEAR_CHILDREN_PAGES = JSON.stringify({
    data: {
        issue: {
            identifier: 'ENG-12',
            title: 'Notes list returns 500 when a note has no title',
            description: '## Why\n\nThe list endpoint crashes on an empty note title.',
            url: 'https://linear.app/example/issue/eng-12/notes-list-returns-500',
            branchName: 'eng-12-notes-list-returns-500',
            state: { name: 'In Progress', type: 'started' },
            team: { key: 'ENG', name: 'Engineering' },
            labels: { nodes: [] },
            parent: null,
            children: {
                nodes: [{ identifier: 'ENG-13', title: 'Add a regression test', state: { type: 'backlog' } }],
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
            },
            comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
    },
});

const LINEAR_PARTIAL_CHILD_PAGE = JSON.stringify({
    data: {
        issue: {
            children: {
                nodes: [{ identifier: 'ENG-14', title: 'Ship the fix', state: { type: 'completed' } }],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
    errors: [{ message: 'late' }],
});

/** A `gh issue view --json` answer: gh returns labels and comment authors as objects. */
const ghIssue = (state: string, body = 'Steps:\n\n1. open the list') =>
    JSON.stringify({
        number: 12,
        title: 'Notes list returns 500 when a note has no title',
        body,
        state,
        url: 'https://github.com/example/repo/issues/12',
        labels: [{ name: 'bug' }, { name: 'web' }],
        comments: [
            { author: { login: 'second' }, createdAt: '2026-02-02T10:00:00.000Z', body: 'second' },
            { author: { login: 'first' }, createdAt: '2026-02-01T10:00:00.000Z', body: 'first' },
        ],
    });

describe('detect.sh', () => {
    it.each([
        ['https://github.com/example/repo/issues/12', 'github'],
        ['#12', 'github'],
        ['12', 'github'],
        ['https://linear.app/example/issue/eng-12/notes-list-returns-500', 'linear'],
        ['ABC-12', 'linear'],
        ['ENG-1', 'linear'],
        ['A-9', 'linear'],
        ['https://linear.app/team-1/issue/ENG-12/title', 'linear'],
        ['https://linear.app/ws/issue/eng-12/slug?x=1', 'linear'],
        ['https://github.com/example/repo/issues/12#issuecomment-123', 'github'],
        ['https://github.com/example/repo/issues/12?x=1', 'github'],
        ['https://github.com/example/repo/issues/12/', 'github'],
    ])('routes %s to %s', (argument, tracker) => {
        const out = run(DETECT, [argument], env(bin(['sh', 'grep', 'head', 'tr'])));
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe(`TRACKER=${tracker}\n`);
    });

    it.each([
        ['empty', ''],
        ['spaces only', '   '],
        ['prose with spaces', 'the notes list is broken'],
        ['another host', 'https://gitlab.com/example/repo/-/issues/3'],
        ['a bare word', 'justwords'],
        ['a number with a tail', '12abc'],
        ['a key with a second dash', 'A-x-1'],
        ['a dash with no key', '-12'],
        ['a bare hash', '#'],
        ['a github lookalike host', 'https://github.com.evil.com/example/repo/issues/1'],
        ['a github url with a junk tail', 'https://github.com/example/repo/issues/12abc'],
        ['a linear url without an issue path', 'https://linear.app/example/team'],
        ['a linear url whose issue segment is junk', 'https://linear.app/example/issue/junk'],
    ])('refuses %s with exit 2', (_label, argument) => {
        const out = run(DETECT, [argument], env(bin(['sh'])));
        expect(out.status, JSON.stringify(argument)).toBe(2);
        expect(out.stderr).toContain('usage: detect.sh');
    });

    it('refuses bad usage before it looks at the argument', () => {
        for (const args of [[], ['one', 'two']]) {
            const out = run(DETECT, args, env(bin(['sh'])));
            expect(out.status, String(args.length)).toBe(2);
            expect(out.stderr).toContain('usage: detect.sh');
        }
    });
});

describe('linear fetch.sh', () => {
    const FETCH = join(TRACKERS, 'linear', 'fetch.sh');
    const workspace = (api: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'tr', 'sed', 'jq']);
        linearFake(binDir);
        const log = join(dir, 'linear.log');
        const out = join(dir, 'out');
        mkdirSync(out);
        return {
            log,
            out,
            vars: env(binDir, { TK_LINEAR_API: api, TK_LINEAR_LOG: log, ...vars }),
        };
    };
    const tokens = (stdout: string) =>
        Object.fromEntries(
            stdout
                .split('\n')
                .filter((line) => line.includes('='))
                .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        );

    it.each([
        ['a key-like workspace slug', 'https://linear.app/team-1/issue/ENG-12/title'],
        ['a query instead of a slug', 'https://linear.app/team-1/issue/eng-12?x=1'],
        ['no slug at all', 'https://linear.app/issue/ENG-12'],
    ])('fetches the key after /issue/, never %s', (_label, url) => {
        const ws = workspace(LINEAR_ISSUE);
        const out = run(FETCH, [url, ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: 'ENG-12', N: 'eng-12', TEAM: 'ENG' });
        const calls = readFileSync(ws.log, 'utf8').split('\n').filter(Boolean);
        expect(calls[0]).toContain('id=ENG-12');
        expect(calls[0]).not.toContain('team-1');
    });

    it('prints every token and writes the normalized JSON shape', () => {
        const ws = workspace(LINEAR_ISSUE);
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toEqual({
            REF: 'ENG-12',
            N: 'eng-12',
            STATE: 'open',
            RAW_STATE: 'started',
            TEAM: 'ENG',
            TRACKER: 'linear',
            FILE: `${ws.out}/issue-eng-12.json`,
            SPEC: 'no',
        });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-eng-12.json'), 'utf8'));
        expect(Object.keys(issue)).toEqual([
            'ref',
            'title',
            'body',
            'state',
            'rawState',
            'labels',
            'parent',
            'children',
            'comments',
            'url',
            'extra',
        ]);
        expect(issue.ref).toBe('ENG-12');
        expect(issue.state).toBe('open');
        expect(issue.rawState).toBe('started');
        expect(issue.labels).toEqual(['bug', 'web']);
        expect(issue.parent).toEqual({
            ref: 'ENG-9',
            title: 'Notes reliability',
            body: 'Make the notes area dependable.',
        });
        expect(issue.children).toEqual([
            { ref: 'ENG-13', title: 'Add a regression test', state: 'open' },
            { ref: 'ENG-10', title: 'Ship the fix', state: 'closed' },
        ]);
        // Oldest first, whatever order the tracker answered.
        expect(issue.comments.map((comment: { body: string }) => comment.body)).toEqual(['first', 'second']);
        expect(issue.comments[0]).toEqual({
            author: 'First',
            createdAt: '2026-02-01T10:00:00.000Z',
            body: 'first',
        });
        expect(issue.url).toBe('https://linear.app/example/issue/eng-12/notes-list-returns-500');
        expect(issue.extra).toEqual({ team: 'ENG', branchName: 'eng-12-notes-list-returns-500' });
    });

    it('routes a key carried by a linear.app URL and takes its SPEC verdict from the body', () => {
        const base = JSON.parse(LINEAR_ISSUE) as { data: { issue: { description: string } } };
        base.data.issue.description = `\n\n${MARKER}\n\n## Why\n\n...`;
        const ws = workspace(JSON.stringify(base));
        const out = run(FETCH, ['https://linear.app/example/issue/eng-12/notes-list-returns-500', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: 'ENG-12', SPEC: 'yes' });
    });

    it('lands every comment when the answer spans more than one page', () => {
        const ws = workspace(LINEAR_MORE_PAGES, { TK_LINEAR_CURSOR: LINEAR_COMMENT_PAGE_2 });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-eng-12.json'), 'utf8'));
        expect(issue.comments.map((comment: { body: string }) => comment.body)).toEqual([
            'page 1',
            'page 2b',
            'page 2a',
        ]);
        const calls = readFileSync(ws.log, 'utf8').split('\n').filter(Boolean);
        expect(calls).toHaveLength(2);
        expect(calls[1]).toContain('cursor=c1');
    });

    it('exits 5 on an answer that never stops paging — never a silent truncation', () => {
        const ws = workspace(LINEAR_MORE_PAGES, { TK_LINEAR_CURSOR: LINEAR_ENDLESS_PAGE });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain('more than 20 pages');
        expect(existsSync(join(ws.out, 'issue-eng-12.json'))).toBe(false);
    });

    it.each([
        ['comments', LINEAR_MORE_PAGES, LINEAR_PARTIAL_COMMENT_PAGE],
        ['children', LINEAR_CHILDREN_PAGES, LINEAR_PARTIAL_CHILD_PAGE],
    ])('exits 5 when a %s page rides GraphQL errors beside its nodes', (_field, page1, partial) => {
        const ws = workspace(page1, { TK_LINEAR_CURSOR: partial });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain(`GraphQL errors in a ${_field} page`);
        expect(existsSync(join(ws.out, 'issue-eng-12.json'))).toBe(false);
    });

    it.each([
        ['an errors answer naming the issue', '{"errors":[{"message":"Issue not found"}]}', '0'],
        ['a failed call naming the issue', 'linear: could not find it', '1'],
    ])('answers %s as not found, exit 3', (_label, api, apiExit) => {
        const ws = workspace(api, { TK_LINEAR_API_EXIT: apiExit });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(3);
        expect(out.stderr).toContain('not found');
    });

    it.each([
        ['garbage text', 'linear: not json', '0'],
        ['a GraphQL errors answer', '{"errors":[{"message":"boom"}]}', '0'],
        ['errors riding beside the issue', `${LINEAR_ISSUE.slice(0, -1)},"errors":[{"message":"late"}]}`, '0'],
        ['a non-zero exit without a not-found text', 'linear: connection refused', '1'],
        ['a bare null', 'null', '0'],
        ['an explicit null issue', '{"data":{"issue":null}}', '0'],
        ['data without an issue key', '{"data":{}}', '0'],
        [
            'an answer lacking the state',
            '{"data":{"issue":{"identifier":"ENG-1","title":"t","url":"u","team":{"key":"E"},"labels":{"nodes":[]},"children":{"nodes":[]},"comments":{"nodes":[]}}}}',
            '0',
        ],
        [
            'an answer lacking the team',
            '{"data":{"issue":{"identifier":"ENG-1","title":"t","url":"u","state":{"type":"started"},"labels":{"nodes":[]},"children":{"nodes":[]},"comments":{"nodes":[]}}}}',
            '0',
        ],
        [
            'an answer lacking the url',
            '{"data":{"issue":{"identifier":"ENG-1","title":"t","state":{"type":"started"},"team":{"key":"E"},"labels":{"nodes":[]},"children":{"nodes":[]},"comments":{"nodes":[]}}}}',
            '0',
        ],
    ])('treats %s as an unreadable answer, exit 5', (_label, api, apiExit) => {
        const ws = workspace(api, { TK_LINEAR_API_EXIT: apiExit });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(existsSync(join(ws.out, 'issue-eng-12.json')), _label).toBe(false);
    });

    it('exits 4 when linear is missing or not logged in', () => {
        const dir = scratch();
        const outDir = join(dir, 'out');
        mkdirSync(outDir);
        const withoutLinear = bin(['sh', 'grep', 'head', 'tr', 'sed', 'jq']);
        const out = run(FETCH, ['ENG-12', outDir], env(withoutLinear));
        expect(out.status, out.stderr).toBe(4);
        expect(out.stderr).toContain('linear not on PATH');

        const loggedOut = workspace(LINEAR_ISSUE, { TK_LINEAR_WHOAMI: '1' });
        const whoami = run(FETCH, ['ENG-12', loggedOut.out], loggedOut.vars);
        expect(whoami.status, whoami.stderr).toBe(4);
        expect(whoami.stderr).toContain('linear auth login');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        // No linear and no jq on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh', 'grep', 'head', 'tr']);
        const missing = join(scratch(), 'not-a-dir');
        for (const [label, args] of [
            ['no arguments', []],
            ['one argument', ['ENG-12']],
            ['a missing out-dir', ['ENG-12', missing]],
            ['an argument without a key', ['justwords', join(scratch(), 'out')]],
            ['a linear url without an issue path', ['https://linear.app/example/team', join(scratch(), 'out')]],
            [
                'a linear url whose issue segment is junk',
                ['https://linear.app/example/issue/junk', join(scratch(), 'out')],
            ],
        ] as Array<[string, string[]]>) {
            const out = run(FETCH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: fetch.sh');
        }
    });
});

describe('github fetch.sh', () => {
    const FETCH = join(TRACKERS, 'github', 'fetch.sh');
    const workspace = (view: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'jq']);
        ghFake(binDir);
        const log = join(dir, 'gh.log');
        const out = join(dir, 'out');
        mkdirSync(out);
        return { log, out, vars: env(binDir, { TK_GH_VIEW: view, TK_GH_LOG: log, ...vars }) };
    };
    const tokens = (stdout: string) =>
        Object.fromEntries(
            stdout
                .split('\n')
                .filter((line) => line.includes('='))
                .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        );

    it('prints every token and writes the normalized JSON shape', () => {
        const ws = workspace(ghIssue('OPEN'));
        const out = run(FETCH, ['12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toEqual({
            REF: '#12',
            N: '12',
            STATE: 'open',
            RAW_STATE: 'OPEN',
            TRACKER: 'github',
            FILE: `${ws.out}/issue-12.json`,
            SPEC: 'no',
        });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-12.json'), 'utf8'));
        expect(Object.keys(issue)).toEqual([
            'ref',
            'title',
            'body',
            'state',
            'rawState',
            'labels',
            'parent',
            'children',
            'comments',
            'url',
            'extra',
        ]);
        expect(issue.ref).toBe('#12');
        expect(issue.state).toBe('open');
        expect(issue.rawState).toBe('OPEN');
        expect(issue.labels).toEqual(['bug', 'web']);
        expect(issue.parent).toBeNull();
        expect(issue.children).toEqual([]);
        // Oldest first, and the author flattened to the login.
        expect(issue.comments).toEqual([
            { author: 'first', createdAt: '2026-02-01T10:00:00.000Z', body: 'first' },
            { author: 'second', createdAt: '2026-02-02T10:00:00.000Z', body: 'second' },
        ]);
        expect(issue.url).toBe('https://github.com/example/repo/issues/12');
        expect(issue.extra).toEqual({});
    });

    it('reports a closed issue as STATE=closed with RAW_STATE=CLOSED', () => {
        const ws = workspace(ghIssue('CLOSED'));
        const out = run(FETCH, ['#12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ STATE: 'closed', RAW_STATE: 'CLOSED' });
    });

    it('takes its SPEC verdict from the body the same way every backend does', () => {
        const ws = workspace(ghIssue('OPEN', `\n\n${MARKER}\n\n## Why\n\n...`));
        const out = run(FETCH, ['https://github.com/example/repo/issues/12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: '#12', SPEC: 'yes' });
    });

    it.each([
        ['a fragment', 'https://github.com/example/repo/issues/12#issuecomment-123'],
        ['a query', 'https://github.com/example/repo/issues/12?x=1'],
        ['a trailing slash', 'https://github.com/example/repo/issues/12/'],
    ])('takes the number from a github url carrying %s', (_label, url) => {
        const ws = workspace(ghIssue('OPEN'));
        const out = run(FETCH, [url, ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: '#12', N: '12' });
    });

    it('answers a confirmed missing issue with exit 3', () => {
        const ws = workspace('gh: Could not resolve to an Issue with the number 99.', { TK_GH_VIEW_EXIT: '1' });
        const out = run(FETCH, ['99', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(3);
        expect(out.stderr).toContain('not found');
    });

    it.each([
        ['a failed call', 'gh: authentication required', '1'],
        ['garbage text', 'gh: not json at all', '0'],
        ['an empty answer', '', '0'],
        ['a bare null', 'null', '0'],
    ])('treats %s as an unreadable answer, exit 5', (_label, view, viewExit) => {
        const ws = workspace(view, { TK_GH_VIEW_EXIT: viewExit });
        const out = run(FETCH, ['12', ws.out], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(existsSync(join(ws.out, 'issue-12.json')), _label).toBe(false);
    });

    it('exits 4 when gh is missing or not logged in', () => {
        const dir = scratch();
        const outDir = join(dir, 'out');
        mkdirSync(outDir);
        const withoutGh = bin(['sh', 'jq']);
        const out = run(FETCH, ['12', outDir], env(withoutGh));
        expect(out.status, out.stderr).toBe(4);
        expect(out.stderr).toContain('gh not on PATH');

        const loggedOut = workspace(ghIssue('OPEN'), { TK_GH_AUTH: '1' });
        const auth = run(FETCH, ['12', loggedOut.out], loggedOut.vars);
        expect(auth.status, auth.stderr).toBe(4);
        expect(auth.stderr).toContain('not logged in');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        // No gh and no jq on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh']);
        const missing = join(scratch(), 'not-a-dir');
        for (const [label, args] of [
            ['no arguments', []],
            ['one argument', ['12']],
            ['a missing out-dir', ['12', missing]],
            ['another tracker’s key', ['ABC-12', join(scratch(), 'out')]],
            ['a url with a junk tail', ['https://github.com/example/repo/issues/12abc', join(scratch(), 'out')]],
            ['a url with a mid-segment tail', ['https://github.com/example/repo/issues/12/x', join(scratch(), 'out')]],
        ] as Array<[string, string[]]>) {
            const out = run(FETCH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: fetch.sh');
        }
    });
});

describe('followup.sh', () => {
    const linearFollowup = (mutate: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'jq']);
        linearFake(binDir);
        const log = join(dir, 'linear.log');
        const body = join(dir, 'body.md');
        writeFileSync(body, 'Found while fixing ENG-12: the same crash also hits the archive view.\n');
        return {
            log,
            body,
            vars: env(binDir, {
                TK_LINEAR_API: '{"data":{"issue":{"id":"issue-1","team":{"id":"team-1"}}}}',
                TK_LINEAR_MUTATE: mutate,
                TK_LINEAR_LOG: log,
                ...vars,
            }),
        };
    };

    it('linear: creates the follow-up in the same team and prints REF and URL', () => {
        const ws = linearFollowup(
            '{"data":{"issueCreate":{"success":true,"issue":{"id":"issue-77","identifier":"ENG-77","url":"https://linear.app/example/issue/eng-77"}}}}'
        );
        const out = run(
            join(TRACKERS, 'linear', 'followup.sh'),
            ['ENG-12', 'Archive view crashes on an empty note title', ws.body],
            ws.vars
        );
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=ENG-77');
        expect(out.stdout).toContain('URL=https://linear.app/example/issue/eng-77');
        const calls = readFileSync(ws.log, 'utf8');
        expect(calls).toContain('issue(id:');
        expect(calls).toContain('issueCreate');
        expect(calls).toContain('issueRelationCreate');
    });

    it('linear: never reports a create the answer does not confirm', () => {
        for (const [label, mutate] of [
            ['an empty answer', ''],
            ['garbage', 'linear: refused'],
            ['success false', '{"data":{"issueCreate":{"success":false,"issue":null}}}'],
            ['a success object', '{"data":{"issueCreate":{"success":{},"issue":{"identifier":"ENG-77","url":"u"}}}}'],
            ['a confirmed create with no identity', '{"data":{"issueCreate":{"success":true,"issue":null}}}'],
            ['an unreadable team answer', '{"data":{}}'],
        ] as Array<[string, string]>) {
            const ws = linearFollowup(mutate);
            const out = run(join(TRACKERS, 'linear', 'followup.sh'), ['ENG-12', 'A title', ws.body], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    it('linear: refuses bad usage before any tool check', () => {
        const path = bin(['sh', 'grep', 'head']);
        const body = join(scratch(), 'body.md');
        writeFileSync(body, 'body\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['a missing body file', ['ENG-12', 'A title', join(scratch(), 'gone.md')]],
            ['a REF from another backend', ['#12', 'A title', body]],
            ['an unkeyed REF', ['ENG', 'A title', body]],
        ] as Array<[string, string[]]>) {
            const out = run(join(TRACKERS, 'linear', 'followup.sh'), args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: followup.sh');
        }
    });

    const githubFollowup = (create: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'head', 'jq']);
        ghFake(binDir);
        const log = join(dir, 'gh.log');
        const body = join(dir, 'body.md');
        writeFileSync(body, 'Found while fixing #12: the same crash also hits the archive view.\n');
        return { log, body, vars: env(binDir, { TK_GH_CREATE: create, TK_GH_LOG: log, ...vars }) };
    };

    it('github: creates the follow-up issue and prints REF and URL', () => {
        const ws = githubFollowup('\n\nCreating issue example/repo#77\n\nhttps://github.com/example/repo/issues/77\n');
        const out = run(
            join(TRACKERS, 'github', 'followup.sh'),
            ['#12', 'Archive view crashes on an empty note title', ws.body],
            ws.vars
        );
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=#77');
        expect(out.stdout).toContain('URL=https://github.com/example/repo/issues/77');
        expect(readFileSync(ws.log, 'utf8')).toContain('issue create');
        expect(readFileSync(ws.log, 'utf8')).toContain('--body-file');
    });

    it('github: never reports a create without an issue URL in the answer', () => {
        for (const [label, create] of [
            ['an empty answer', ''],
            ['garbage', 'gh: could not create: validation failed'],
        ] as Array<[string, string]>) {
            const ws = githubFollowup(create);
            const out = run(join(TRACKERS, 'github', 'followup.sh'), ['#12', 'A title', ws.body], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    it('github: refuses bad usage before any tool check', () => {
        const path = bin(['sh']);
        const body = join(scratch(), 'body.md');
        writeFileSync(body, 'body\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['a missing body file', ['#12', 'A title', join(scratch(), 'gone.md')]],
            ['a REF from another backend', ['ENG-12', 'A title', body]],
            ['an unnumbered REF', ['12', 'A title', body]],
        ] as Array<[string, string[]]>) {
            const out = run(join(TRACKERS, 'github', 'followup.sh'), args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: followup.sh');
        }
    });
});

describe('the skill texts that call the trackers', () => {
    it('the fix skill routes through detect.sh and the backend scripts', () => {
        for (const helper of [
            'trackers/detect.sh',
            'trackers/github/fetch.sh',
            'trackers/github/followup.sh',
            'trackers/linear/fetch.sh',
            'trackers/linear/followup.sh',
            'trackers/github/README.md',
            'trackers/linear/README.md',
        ])
            expect(FIX, helper).toContain(`\${CLAUDE_PLUGIN_ROOT}/${helper}`);
        // The normalized contract, in the skill's own words: one state spelling for every backend.
        expect(FIX).toContain('`STATE` is `open` or `closed`');
        expect(FIX).toContain('`RAW_STATE`');
        expect(FIX).toContain('Use the printed values verbatim');
        expect(FIX).toContain('/dev-toolkit:spec-fix');
    });

    it('the fix skill stops on every failed fetch and never derives a token', () => {
        expect(FIX).toContain('Every non-zero exit is a STOP');
        expect(FIX).toContain('never retry with a different command');
        expect(FIX).toContain('never continue on a guessed issue');
        expect(FIX).toContain('A failed or unreadable fetch is never an empty issue');
    });

    it('spec-fix takes every issue argument through the trackers, with no inline gh', () => {
        expect(SPEC_FIX).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh');
        expect(SPEC_FIX).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh');
        expect(SPEC_FIX).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh');
        expect(SPEC_FIX).toContain('SPEC=yes');
        expect(SPEC_FIX).toContain('is a STOP, never "no spec → use fix"');
        expect(SPEC_FIX).not.toContain('gh issue view');
    });

    it('plan-linear-issue Step 0 reads the moved linear fetch and stops on a closed issue', () => {
        expect(PLAN).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh');
        expect(PLAN).toContain('STATE=`closed`');
        // Callers read only the normalized tokens: no raw Linear state spelling survives.
        expect(PLAN).not.toMatch(/completed|canceled/);
    });

    it('the old per-source docs are gone', () => {
        expect(
            existsSync(fileURLToPath(new URL('../../plugins/dev-toolkit/skills/fix/sources', import.meta.url)))
        ).toBe(false);
    });
});
