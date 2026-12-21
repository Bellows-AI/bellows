import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT } from './fixtures/repo-files.js';
import { runAsync } from './fixtures/run-async.js';

/*
 * scripts/lane-lib.sh is the harness test-jobs.sh and test-k8s.sh share. These run the real library under bash
 * with the outermost boundary faked: the evidence bundle the first FAIL writes, and the long-lived node helper
 * behind api and field (scripts/lane-api.mjs) against a loopback server.
 */

const dirs: string[] = [];
const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'lane-lib-'));
    dirs.push(dir);
    return dir;
};
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const lib = (dir: string, body: string): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    runAsync(
        'bash',
        [
            '-c',
            `set -uo pipefail; TIMINGS_FILE="$1/t.tsv"; CHECKS_FILE="$1/t.checks.tsv"; pass=0; fail=0; : >"$CHECKS_FILE"\n. "$2/scripts/lane-lib.sh"\n${body}`,
            '_',
            dir,
            REPO_ROOT,
        ],
        { cwd: REPO_ROOT }
    );

describe('the lane evidence bundle', () => {
    it('is written by the first bad(), under evidence-<phase>, with the lane hook output', async () => {
        const dir = scratch();
        const result = await lib(
            dir,
            `lane_collect_evidence() { echo "hook saw $1" >"$1/hook.txt"; }
begin_phase demo
ok 'fine'
bad 'broken' 'wanted 1, got 2'
bad 'second' 'later failure'`
        );
        expect(result.stdout).toContain('FAIL broken');
        const evidence = join(dir, 'evidence-demo');
        expect(readFileSync(join(evidence, 'failure.txt'), 'utf8')).toContain('wanted 1, got 2');
        expect(readFileSync(join(evidence, 'failure.txt'), 'utf8')).toContain('check\tbroken');
        expect(readFileSync(join(evidence, 'checks.tsv'), 'utf8')).toContain('FAIL\tbroken');
        expect(readFileSync(join(evidence, 'hook.txt'), 'utf8')).toContain('hook saw');
        // Only the first FAIL takes a bundle.
        expect(readFileSync(join(evidence, 'failure.txt'), 'utf8')).not.toContain('later failure');
        expect(readdirSync(dir).filter((name) => name.startsWith('evidence-'))).toEqual(['evidence-demo']);
    });

    it('is never written by a passing run', async () => {
        const dir = scratch();
        await lib(dir, `begin_phase demo\nok 'fine'`);
        expect(existsSync(join(dir, 'evidence-demo'))).toBe(false);
    });

    it('survives a lane hook that fails', async () => {
        const dir = scratch();
        const result = await lib(dir, `lane_collect_evidence() { return 1; }\nbegin_phase demo\nbad 'broken' 'x'`);
        expect(result.status).toBe(0);
        expect(existsSync(join(dir, 'evidence-demo', 'failure.txt'))).toBe(true);
    });
});

describe('the lane api helper', () => {
    it('answers api and field through one process, for concurrent callers too', async () => {
        const dir = scratch();
        const server = createServer((req, res) => {
            res.setHeader('content-type', 'application/json');
            res.end(`{"path":"${req.url}","auth":"${req.headers.authorization ?? ''}",\n "n": 1}`);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        try {
            const result = await lib(
                dir,
                `lane_api_start
BASE="http://127.0.0.1:${port}"
AUTH_HEADER='Bearer t'
one="$(api GET /one)"
api POST /two '{"a":1}' >"$1/two.out" &
first=$!
api GET /three >"$1/three.out" &
wait "$first" $!
printf 'one=%s\\n' "$one"
printf 'field=%s\\n' "$(field '{"a":"x\\ny"}' a)"
printf 'missing=[%s]\\n' "$(field '{"a":1}' b)"
printf 'broken=[%s]\\n' "$(field 'not json' a)"
printf 'refused=%s\\n' "$(BASE=http://127.0.0.1:1 api GET /x | cut -c1-3)"
lane_api_stop`
            );
            expect(result.stderr).toBe('');
            expect(result.stdout).toContain('one=200\t{"path":"/one","auth":"Bearer t", "n": 1}');
            expect(readFileSync(join(dir, 'two.out'), 'utf8')).toBe('200\t{"path":"/two","auth":"Bearer t", "n": 1}');
            expect(readFileSync(join(dir, 'three.out'), 'utf8')).toBe(
                '200\t{"path":"/three","auth":"Bearer t", "n": 1}'
            );
            expect(result.stdout).toContain('field=x\ny');
            expect(result.stdout).toContain('missing=[]');
            expect(result.stdout).toContain('broken=[]');
            expect(result.stdout).toContain('refused=000');
        } finally {
            server.close();
        }
    });

    it('says so, and never hangs, when the helper is not running', async () => {
        const dir = scratch();
        const result = await lib(dir, `BASE=http://127.0.0.1:1\napi GET /x`);
        expect(result.stdout).toBe('000\tlane api helper is not running');
    });
});

describe('the checkout tree guard', () => {
    const gitRepo = async (): Promise<string> => {
        const repo = scratch();
        const git = (...args: string[]) => runAsync('git', ['-C', repo, ...args], { cwd: repo });
        await git('init', '-q');
        writeFileSync(join(repo, 'tracked'), 'one\n');
        // Ignored through the repository's own exclude file: git status honours it as it does a .gitignore.
        writeFileSync(join(repo, '.git', 'info', 'exclude'), 'ignored/\n');
        await git('add', 'tracked');
        const who = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
        await git(...who, 'commit', '-q', '-m', 'init');
        return repo;
    };

    // One run: snapshot, the mutation in between, then the check, as test-jobs.sh calls them.
    const guard = (repo: string, mutation: string, before = '') =>
        lib(
            scratch(),
            `R=${JSON.stringify(repo)}
${before}
lane_tree_snapshot "$R" >"$1/before" 2>&1; s=$?
${mutation}
lane_tree_check 'tree' "$R" "$1/before" "$s"`
        );

    it('passes when the run changes nothing', async () => {
        const result = await guard(await gitRepo(), ':');
        expect(result.stdout).toContain('ok   tree');
    });

    it('passes on a tree already dirty before the run', async () => {
        const result = await guard(await gitRepo(), ':', 'touch "$R/dev-note"; echo two >>"$R/tracked"');
        expect(result.stdout).toContain('ok   tree');
    });

    it('fails naming a new untracked file in the root', async () => {
        const result = await guard(await gitRepo(), 'touch "$R/step-1"');
        expect(result.stdout).toContain('FAIL tree');
        expect(result.stdout).toContain('step-1');
    });

    it('fails naming a new file in a subdirectory, not just the directory', async () => {
        const result = await guard(await gitRepo(), 'mkdir -p "$R/a/b"; touch "$R/a/b/x"');
        expect(result.stdout).toContain('FAIL tree');
        expect(result.stdout).toContain('a/b/x');
    });

    it('fails on a tracked file the run modified or deleted', async () => {
        const modified = await guard(await gitRepo(), 'echo two >>"$R/tracked"');
        expect(modified.stdout).toContain('FAIL tree');
        expect(modified.stdout).toContain('M tracked');
        const deleted = await guard(await gitRepo(), 'rm "$R/tracked"');
        expect(deleted.stdout).toContain('FAIL tree');
        expect(deleted.stdout).toContain('D tracked');
    });

    it('ignores a gitignored file', async () => {
        const result = await guard(await gitRepo(), 'mkdir -p "$R/ignored"; touch "$R/ignored/x"');
        expect(result.stdout).toContain('ok   tree');
    });

    describe('never passes when the checkout cannot be read', () => {
        const unreadable = (stdout: string) => {
            expect(stdout).toContain('FAIL tree');
            expect(stdout).toContain('could not read');
            expect(stdout).not.toContain('ok   ');
        };

        it('before the run: a directory that is not a repository', async () => {
            unreadable((await guard(scratch(), ':')).stdout);
        });

        it('after the run: the repository is gone', async () => {
            const result = await guard(await gitRepo(), 'rm -rf "$R/.git"');
            unreadable(result.stdout);
            expect(result.stdout).toContain('after the run');
        });

        it('a missing path', async () => {
            unreadable((await guard(join(scratch(), 'missing'), ':')).stdout);
        });
    });
});

describe('the replay lane helpers', () => {
    const usageBlock = (input: number | null, extra: object = {}) => ({
        state: 'unmeasured',
        tokens: { input, output: 0 },
        counts: { sessions: 0, runs: 0, tasks: 0 },
        ...extra,
    });

    it('lane_check and lane_atleast fail on an unconfirmed read and compare a confirmed one', async () => {
        const result = await lib(
            scratch(),
            `begin_phase demo
lane_check 'empty' '' 1
lane_check 'question' '?' 1
lane_check 'unread' 'unread: no answer' 1
lane_check 'equal' 3 3
lane_check 'differ' 2 3
lane_atleast 'blank' '' 1
lane_atleast 'text' '1x' 1
lane_atleast 'enough' 2 1
lane_atleast 'short' 0 1`
        );
        for (const name of ['empty', 'question', 'unread', 'differ', 'blank', 'text', 'short']) {
            expect(result.stdout, name).toContain(`FAIL ${name}\n`);
        }
        for (const name of ['equal', 'enough']) expect(result.stdout, name).toContain(`ok   ${name}\n`);
    });

    it('lane_allowance_read and lane_allowance_unchanged accept only an anchored "<digits>|<digits>" read', async () => {
        const result = await lib(
            scratch(),
            `begin_phase demo
for v in '1x|2x' '|' '12' '' 'x12|340' '12|340y' '1|2|3' '12|340'; do lane_allowance_read "read[$v]" "$v"; done
lane_allowance_unchanged 'same' '12|340' '12|340'
lane_allowance_unchanged 'moved' '12|340' '12|341'
lane_allowance_unchanged 'garbage twice' '1x|2x' '1x|2x'
lane_allowance_unchanged 'empty twice' '' ''`
        );
        for (const v of ['1x|2x', '|', '12', '', 'x12|340', '12|340y', '1|2|3']) {
            expect(result.stdout, v).toContain(`FAIL read[${v}]\n`);
        }
        expect(result.stdout).toContain('ok   read[12|340]\n');
        expect(result.stdout).toContain('ok   same\n');
        for (const name of ['moved', 'garbage twice', 'empty twice'])
            expect(result.stdout, name).toContain(`FAIL ${name}\n`);
    });

    it('lane_usage_totals never accepts an unusable or stale snapshot', async () => {
        const cases: [string, unknown, string][] = [
            ['totals null', null, '2999-01-01T00:00:00.000Z'],
            ['totals empty', {}, '2999-01-01T00:00:00.000Z'],
            ['a non-numeric token field', usageBlock(null, { tokens: { input: 'x' } }), '2999-01-01T00:00:00.000Z'],
            ['an unknown state', usageBlock(0, { state: 'bogus' }), '2999-01-01T00:00:00.000Z'],
            ['missing counts', usageBlock(0, { counts: undefined }), '2999-01-01T00:00:00.000Z'],
            ['a stale fetchedAt', usageBlock(0), '2000-01-01T00:00:00.000Z'],
            ['a valid snapshot', usageBlock(0), '2999-01-01T00:00:00.000Z'],
        ];
        for (const [name, totals, fetchedAt] of cases) {
            const server = createServer((_req, res) => {
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({ telemetry: { usage: { totals } }, meta: { fetchedAt } }));
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            const { port } = server.address() as { port: number };
            try {
                const result = await lib(
                    scratch(),
                    `lane_api_start
BASE="http://127.0.0.1:${port}"
out="$(lane_usage_totals 0.1 1)"
echo "rc=$? out=$out"
lane_api_stop`
                );
                const valid = name === 'a valid snapshot';
                expect(result.stdout, name).toContain(valid ? `rc=0 out=${JSON.stringify(totals)}` : 'rc=1 out=\n');
            } finally {
                server.close();
            }
        }
    });

    it('lane_data, lane_usage_totals and lane_allowance_sql read what the replay phases assert on', async () => {
        let reads = 0;
        const server = createServer((_req, res) => {
            reads += 1;
            const fetchedAt = reads < 3 ? '2000-01-01T00:00:00.000Z' : '2999-01-01T00:00:00.000Z';
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ telemetry: { usage: { totals: usageBlock(reads) } }, meta: { fetchedAt } }));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        try {
            const result = await lib(
                scratch(),
                `lane_data '{"ok":true,"data":{"id":"abc","n":0}}' data.id
echo
lane_data '{"data":{"n":0}}' data.n
echo
lane_data '{"data":{}}' data.missing
echo
lane_data 'not json' data.id
echo
lane_api_start
BASE="http://127.0.0.1:${port}"
lane_usage_totals 0.1
echo
lane_api_stop
lane_allowance_sql org-x`
            );
            const lines = result.stdout.split('\n');
            expect(lines.slice(0, 4)).toEqual(['abc', '0', '', '']);
            expect(lines[4]).toBe(JSON.stringify(usageBlock(3)));
            expect(lines[5]!.split("'org-x'")).toHaveLength(6);
            expect(lines[5]).toContain('from org_token_usage');
            expect(lines[5]).toContain(
                "and not (root_job_id = any(array(select id::text from job where org_id = 'org-x' and is_replay)))"
            );
        } finally {
            server.close();
        }
    });
});

describe('lane_kill_pod_hard', () => {
    it('lane_kill_pod_hard deletes with no grace, forced, bounded', async () => {
        const dir = scratch();
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        writeFileSync(join(bin, 'kubectl'), `#!/bin/sh\nprintf '%s\\n' "$*" >"${dir}/argv"\n`, { mode: 0o755 });
        const r = await lib(dir, `PATH="${bin}:$PATH" NAMESPACE=lane-ns lane_kill_pod_hard some-pod -l x=y`);
        expect(r.status).toBe(0);
        const argv = readFileSync(join(dir, 'argv'), 'utf8');
        for (const part of [
            'delete pod',
            'some-pod',
            '-n lane-ns',
            '--grace-period=0',
            '--force',
            '--request-timeout=20s',
        ])
            expect(argv).toContain(part);
    });
});
