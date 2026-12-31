import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * One file per phase behind the lane scripts (scripts/lanes/<lane>/<phase>.sh): the script sources them in
 * lane order and each guards itself with selected_phase. These pins are the dispatcher: every phase the
 * lane lists in --help has its file, every file is sourced exactly once in the order it was written, and no
 * phase picks its board port from the ones a stopped board used.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const sourced = (script: string, lane: string): string[] =>
    [...read(script).matchAll(new RegExp(`^\\. "\\$REPO/scripts/lanes/${lane}/([^"]+)\\.sh"$`, 'gm'))].map(
        (match) => match[1] as string
    );
const files = (lane: string): string[] =>
    readdirSync(join(ROOT, 'scripts/lanes', lane))
        .map((name) => name.replace(/\.sh$/, ''))
        .sort();

// What `scripts/test-jobs.sh --help` listed before the phases moved into files.
const JOBS_PHASES = [
    'board',
    'driver',
    'services',
    'orphan-reaper',
    'node-disruption',
    'run-deadline',
    'review',
    'acceptance',
    'compose-driver',
    'auth',
    'cooperative-stop',
    'tool-isolation',
    'credential-canary',
    'image-checks',
    'ask-user-question',
    'question-round-trip',
    'finish-gate',
    'pinned-skills',
    'repo-skills',
    'driver-kill',
    'capacity',
    'mcp',
    'agent-action',
    'claude-gateway',
    'replay',
    'subtasks',
];
// What `scripts/test-k8s.sh --help` lists after `smoke`; smoke is the lane's own prerequisites, not a file.
const K8S_PHASES = [
    'admission',
    'workspace',
    'recovery',
    'services',
    'takeover',
    'control',
    'acceptance',
    'observability',
    'credential-canary',
    'drain',
    'replicas',
    'bench',
    'opencode-gateway',
    'subtasks',
];
const GUARD = /^if (selected_phase |\[ "\$PHASE" = )/m;

describe('the lane phase files', () => {
    it('test-jobs: --help lists exactly the phases that were listed before, and each has its file', () => {
        const help = spawnSync('bash', ['scripts/test-jobs.sh', '--help'], { cwd: ROOT, encoding: 'utf8' }).stdout;
        const listed = help
            .slice(help.indexOf('Phases:'), help.indexOf('A comma list'))
            .replace('Phases: all (default),', '')
            .split(/[\s,]+/)
            .filter(Boolean)
            .sort();
        expect(listed).toEqual([...JOBS_PHASES].sort());
        for (const phase of JOBS_PHASES) expect(files('jobs'), phase).toContain(phase);
    });

    it('lists the phases the lane runs, without the GitHub helper phase', () => {
        for (const path of [
            'scripts/test-jobs.sh',
            'scripts/test-jobs-groups.mjs',
            '.github/workflows/lanes-nightly.yml',
        ]) {
            expect(readFileSync(join(ROOT, path), 'utf8'), path).not.toContain('github-credential');
        }
        // The route alternation keeps the unquoted word until the board's credential route goes.
        expect(readFileSync(join(ROOT, 'scripts/test-jobs-changed.mjs'), 'utf8')).not.toMatch(/'github-credential'/);
        expect(existsSync(join(ROOT, 'scripts/lanes/jobs/github-credential.sh'))).toBe(false);
        expect(existsSync(join(ROOT, 'server/src/offline-mint.ts'))).toBe(false);
        expect(readFileSync(join(ROOT, 'scripts/test-jobs.sh'), 'utf8')).not.toMatch(/MINT_PORT|IMAGE_GH|mint_pid/);
    });

    it('test-jobs: every file is sourced exactly once, and each holds its own selected_phase guard', () => {
        expect(sourced('scripts/test-jobs.sh', 'jobs').sort()).toEqual(files('jobs'));
        for (const file of files('jobs')) {
            expect(read(`scripts/lanes/jobs/${file}.sh`), file).toMatch(GUARD);
        }
    });

    it('test-k8s: every phase its --phase accepts has its file, each sourced once with its own guard', () => {
        const help = spawnSync('bash', ['scripts/test-k8s.sh', '--help'], { cwd: ROOT, encoding: 'utf8' }).stdout;
        const listed = /--phase all\|smoke\|([a-z|-]+)\]/.exec(help)?.[1]?.split('|') ?? [];
        expect(listed.sort()).toEqual([...K8S_PHASES].sort());
        for (const phase of K8S_PHASES) expect(files('k8s'), phase).toContain(phase);
        expect(sourced('scripts/test-k8s.sh', 'k8s').sort()).toEqual(files('k8s'));
        for (const file of files('k8s')) {
            expect(read(`scripts/lanes/k8s/${file}.sh`), file).toMatch(GUARD);
        }
    });

    it('sources the test-jobs phases in lane order: the order of the phases test-jobs-changed.mjs lists', () => {
        const order = sourced('scripts/test-jobs.sh', 'jobs');
        const mapped = [...read('scripts/test-jobs-changed.mjs').matchAll(/^ {4}'([a-z-]+)',$/gm)].map((m) => m[1]);
        const common = mapped.filter((phase) => order.includes(phase as string));
        expect(order.filter((phase) => common.includes(phase))).toEqual(common);
    });

    it('test-jobs: every board a phase starts has a port of its own inside the ten-port slice', () => {
        const script = read('scripts/test-jobs.sh');
        const offsets = [...script.matchAll(/^[A-Z_]+_PORT=\$\(\(PORT \+ (\d+)\)\)$/gm)].map((m) => Number(m[1]));
        expect(offsets.length).toBeGreaterThanOrEqual(5);
        expect(new Set(offsets).size).toBe(offsets.length);
        expect(Math.max(...offsets)).toBeLessThan(10);
        for (const file of files('jobs')) {
            expect(read(`scripts/lanes/jobs/${file}.sh`), file).not.toMatch(/\bPORT \+ \d/);
        }
    });
});

/*
 * The subtask phases (scripts/lanes/{jobs,k8s}/subtasks.sh) run only on a docker daemon and a cluster, so what can be
 * decided on paper is pinned here: the probe's call survives a relay that is not up yet, the docker lane hands the probe
 * its arguments whole, and neither lane takes any error for a refusal or compares two commits it never read.
 */
describe('the subtask lane phases', () => {
    const probe = createRequire(import.meta.url)(join(ROOT, 'scripts/lane-subtask-probe.cjs')) as {
        startSubtask: (
            executor: string,
            repo: string,
            command: string,
            options: { url: string; deadlineMs: number; retryMs: number }
        ) => Promise<{ status: number; id: string; error: string }>;
    };
    const ID = '99999999-9999-4999-8999-999999999999';

    it('the probe repeats a call a relay that is not up yet failed, with one idempotency key, and reads the id', async () => {
        const keys: string[] = [];
        let calls = 0;
        const server = createServer((request, reply) => {
            const chunks: Buffer[] = [];
            request.on('data', (chunk: Buffer) => chunks.push(chunk));
            request.on('end', () => {
                calls += 1;
                keys.push(JSON.parse(Buffer.concat(chunks).toString()).params.arguments.idempotencyKey);
                if (calls < 3) return void reply.writeHead(503).end('{}');
                reply.writeHead(200, { 'content-type': 'application/json' });
                reply.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { id: ID } } }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        try {
            const answer = await probe.startSubtask('-', '-', 'look', {
                url: `http://127.0.0.1:${port}/bellows/mcp`,
                deadlineMs: 10_000,
                retryMs: 10,
            });
            expect(answer).toMatchObject({ status: 200, id: ID });
            expect(calls).toBe(3);
            expect(new Set(keys).size).toBe(1);
        } finally {
            server.close();
        }
    });

    it('the probe gives up within its bound when nothing ever listens, and reports no id', async () => {
        const started = Date.now();
        const answer = await probe.startSubtask('-', '-', 'look', {
            url: 'http://127.0.0.1:1/bellows/mcp',
            deadlineMs: 300,
            retryMs: 20,
        });
        expect(answer.id).toBe('');
        expect(answer.error).toContain('unreachable');
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    const readerReport = (dir: string) => {
        const scratch = mkdtempSync(join(tmpdir(), 'lane-st-'));
        spawnSync('node', [join(ROOT, 'scripts/lane-subtask-probe.cjs'), 'reader', dir], {
            env: { ...process.env, LANE_ST_SCRATCH: scratch, LANE_ST_HOLD_S: '1', LANE_ST_ADDR_WAIT_S: '0' },
            encoding: 'utf8',
        });
        return JSON.parse(readFileSync(join(scratch, '.lane-st-report'), 'utf8')) as Record<string, unknown>;
    };

    it('the reader of a directory with no file to read says so, and none of its tries can pass for a refusal', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lane-st-empty-'));
        mkdirSync(join(dir, '.git'));
        const report = readerReport(dir);
        expect(report.error).toContain('no file to read');
        for (const key of ['read1', 'append', 'rename', 'delete', 'copy'])
            expect([key, report[key]]).toEqual([key, report.error]);
        expect(report.still).toBe(false);
    });

    it('the reader of a directory with a file reads it', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lane-st-full-'));
        writeFileSync(join(dir, 'note.txt'), 'tracked\n');
        const report = readerReport(dir);
        // The directory is writable here, so its own file is renamed away by the probe's tries: only the read is the point.
        expect(report).toMatchObject({ read1: 'tracked', scratch: 'ok' });
        expect(report.error).toBeUndefined();
    });

    it('the docker lane hands the probe each argument whole, a command with spaces included', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        const text = /^st_probe\(\) \{.*?^\}/ms.exec(lane)?.[0] ?? '';
        expect(text).not.toBe('');
        const run = spawnSync(
            'bash',
            [
                '-c',
                `st_probe_b64=QUJD; ${text}\nline="$(st_probe coordinator exec - 'read the files and report')"; echo "$line"`,
            ],
            { encoding: 'utf8' }
        );
        const rest = run.stdout.split('node /tmp/lane-st-probe.cjs ')[1] ?? '';
        const args = spawnSync('bash', ['-c', `printf '%s\\n' ${rest}`], { encoding: 'utf8' })
            .stdout.trim()
            .split('\n');
        expect(args).toEqual(['coordinator', 'exec', '-', 'read the files and report']);
    });

    it.each(['scripts/lanes/jobs/subtasks.sh', 'scripts/lanes/k8s/subtasks.sh'])(
        '%s takes only EROFS for a refusal and compares commits only once both are 40 hex digits',
        (script) => {
            const lane = read(script);
            expect(lane).toContain('EROFS');
            expect(lane).not.toMatch(/\*\) ok "\$1" ;;/);
            expect(lane).toContain('st_is_sha');
            expect(lane).toContain('LANE_ST_HOLD_S');
        }
    );

    it('the docker phase boots a board with MCP on a loopback URL and a gateway that names it, and puts the ordinary ones back', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        expect(lane).toContain('MCP_ENABLED=true');
        expect(lane).toContain('ST_BOARD_HOST=127.0.0.1');
        expect(lane).toContain('"HOST=$ST_BOARD_HOST" MCP_ENABLED=true');
        expect(lane).toContain('GATEWAY_BOARD_URL=$BASE');
        expect(lane).toMatch(/BASE="\$st_saved_base"\n\s+LANE_BOARD_ENV=\(\)\n\s+GATEWAY_EXTRA_ENV=\(\)/);
        // The board is up before the first coordinator is created.
        expect(lane.indexOf('start_gateway')).toBeLessThan(lane.indexOf("st_coordinator 'start a subtask'"));
    });

    it('the docker phase no longer waits for a quiet thread: it counts the runs besides the root, and an unread count fails', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        expect(lane).not.toContain('st_quiet');
        const text = /^st_extra_runs\(\) \{.*?^\}/ms.exec(lane)?.[0] ?? '';
        expect(text).not.toBe('');
        const counted = (psql: string) =>
            spawnSync('bash', ['-c', `compose() { ${psql}; }; DB=x; ${text}\nst_extra_runs root`], { encoding: 'utf8' })
                .stdout;
        expect(counted('echo 0')).toBe('0');
        expect(counted('echo 3')).toBe('3');
        expect(counted('echo')).toBe('unread');
        expect(counted('echo oops')).toBe('unread');
        expect(counted('return 1')).toBe('unread');
        // The check goes through lane_check, which fails on "unread" and compares with 0.
        expect(lane).toMatch(/st_no_wake\(\).*?lane_check "\$1" "\$\(st_extra_runs "\$2"\)" 0/s);
    });

    it('the docker lane never calls the board from a tool: the model calls the tools, and no st_probe role carries the relay key', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        // A tool's environment has no relay key on purpose (docker/executor-common/factory-tool.cjs): a probe run by Bash could
        // only be refused. The roles that call the board with a key are the kind stub's.
        expect(lane).not.toMatch(/st_probe (coordinator|coordinator-two)\b/);
        expect(lane).toContain('st_search start_subtask');
        expect(lane).toContain('st_mcp start_subtask');
        expect(lane).toContain('st_mcp wait_task');
        expect(lane).toContain('st_mcp get_task_result');
        expect(lane).toContain('st_mcp create_task');
        // Every script of a model that calls a board tool loads the tools first.
        for (const script of lane.match(/st_model \S+ "\$\(st_script \\\n(?:.*\\\n)*.*\)"\)?/g) ?? []) {
            const calls = /st_mcp /.test(script);
            if (calls) expect(script, script).toMatch(/st_search /);
        }
    });

    it('the lanes check the relay of the parent against controls, the end with the asker, and delegation both ways', () => {
        const docker = read('scripts/lanes/jobs/subtasks.sh');
        expect(docker).toContain('a listener of the caller answers at that address, control');
        expect(docker).toContain("the relay of the caller is refused at the caller's address");
        expect(docker).toContain("nothing listens on the relay's port at the caller's address, control");
        expect(docker).toContain('the subtask is stopped with the run that asked');
        expect(docker).toContain('create_task is not an error with delegation on');
        expect(docker).toContain('create_task answers DELEGATION_DISABLED with delegation off');
        expect(docker).toContain('"enabled":false');
        expect(docker).toContain('"enabled":true');
        expect(docker).toContain('st_repo_case edited yes');
        expect(docker).toContain('st_repo_case untouched no');
        expect(docker).toContain('the file is restored, so the run has nothing to commit');
        const kind = read('scripts/lanes/k8s/subtasks.sh');
        expect(kind).toContain('st_repo_case edited yes');
        expect(kind).toContain('st_repo_case untouched no');
        expect(kind).toContain("nothing listens on the relay's port at the parent's own address");
        expect(kind).toContain("the parent's relay refuses a call without the key, control");
        expect(kind).toContain('the file is restored, so the run has nothing to commit');
    });

    it('the kind lane checks one node only where there was a choice, and says skipped otherwise', () => {
        const kind = read('scripts/lanes/k8s/subtasks.sh');
        const branch = /if \[ "\$st_nodes" -ge 2 \][^\n]*; then(.*?)\n {4}else\n(.*?)\n {4}fi/s.exec(kind);
        expect(branch).not.toBeNull();
        expect(branch![1]).toContain('are on one node');
        expect(branch![2]).toContain('skip subtasks: the parent and its subtask are on one node');
        expect(branch![2]).not.toMatch(/\bok\b/);
        // An unread node count is no count: the comparison is made only when it is a number of at least two.
        expect(kind).toMatch(/st_nodes="\$\(kubectl get nodes/);
    });

    it('the kind lane installs MCP under an https origin, which the chart demands', () => {
        const lane = read('scripts/test-k8s.sh');
        const install = lane.slice(lane.indexOf('\nPORT=18080'));
        expect(install).toContain('--set mcp.enabled=true');
        expect([...install.matchAll(/^auth_sets "([^"]*)"/gm)].map((m) => m[1])).toEqual(['https://127.0.0.1:$PORT']);
    });

    it('the kind lane counts the nodes that take pods', () => {
        const awk = /st_nodes="\$\(kubectl get nodes[\s\S]*?\n\s*(awk .*)\)"/.exec(
            read('scripts/lanes/k8s/subtasks.sh')
        );
        expect(awk).not.toBeNull();
        const count = (rows: string) =>
            spawnSync('sh', ['-c', awk![1]!], { input: rows, encoding: 'utf8' }).stdout.trim();
        // kubectl prints an empty column for a field the node does not have.
        expect(count('cp\t\tNoSchedule\nw1\t\t\nw2\t\tPreferNoSchedule\nw3\ttrue\tNoSchedule\n')).toBe('2');
        expect(count('')).toBe('0');
    });

    it('removes its executors, then their connections, and nobody else’s: the phases after it store their own', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        const helper = /^st_drop_executors\(\) \{.*?^\}/ms.exec(lane)?.[0] ?? '';
        const executors = [
            { id: 'e1', name: 'claude', providerConnectionId: 'idle' },
            { id: 'e2', name: 'st-reader1-x', providerConnectionId: 'c2' },
            { id: 'e3', name: 'st-coord1-x', providerConnectionId: 'c3' },
        ];
        const stubs = [
            `api() { if [ "$1" = GET ]; then printf '200\\t%s' "$LIST"; else echo "$1 $2" >&2; printf '200\\t{}'; fi; }`,
            `status() { printf '%s' "\${1%%$'\\t'*}"; }`,
            `body() { printf '%s' "\${1#*$'\\t'}"; }`,
        ];
        const { stderr } = spawnSync('bash', ['-c', [...stubs, helper, 'st_drop_executors'].join('\n')], {
            env: { PATH: process.env.PATH ?? '', LIST: JSON.stringify({ executors }) },
            encoding: 'utf8',
        });
        expect(stderr.trim().split('\n')).toEqual([
            'DELETE /api/org/executors/e2',
            'DELETE /api/org/executors/e3',
            'DELETE /api/provider-connections/c2',
            'DELETE /api/provider-connections/c3',
        ]);
        expect(lane.match(/^ *st_drop_executors$/gm)).toHaveLength(7);
    });

    it('the question case reads the board’s database as "unread" when it fails, and an unread count is never idle', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        const fn = (name: string) => new RegExp(`^${name}\\(\\) \\{.*?^\\}`, 'ms').exec(lane)?.[0] ?? '';
        const helpers = [fn('st_psql'), fn('st_await_idle')];
        const run = (compose: string, call: string) =>
            spawnSync('bash', ['-c', [compose, 'DB=db', ...helpers, call].join('\n')], {
                env: { PATH: process.env.PATH ?? '' },
                encoding: 'utf8',
            });
        expect(helpers.every((text) => text !== '')).toBe(true);
        expect(run('compose() { return 1; }', 'st_psql "select 1"').stdout).toBe('unread');
        expect(run('compose() { return 0; }', 'st_psql "select 1"').stdout).toBe('unread');
        expect(run('compose() { printf "%s\\n" 3; }', 'st_psql "select 1"').stdout).toBe('3');
        // A count that could not be read never counts as "nothing is running"; a zero does.
        expect(run('compose() { return 1; }', 'st_await_idle job 1').status).toBe(1);
        expect(run('compose() { printf "%s\\n" 0; }', 'st_await_idle job 1').status).toBe(0);
    });

    it('releases the subtask’s step only once its stop reached the driver, whose words it reads', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        expect(lane).toMatch(
            /st_await_stop "\$st_sub4" 60[\s\S]*?lane_use "\$st_sub4"\n +lane_touch \/task\/\.lane-st-go\n.*await_settled "\$st_sub4" 120/
        );
        expect(lane).toContain('grep -F "job $1: stop requested"');
        expect(read('driver/src/loop/loop-attempt.ts')).toContain('job ${job.id}: stop requested');
    });

    it('the kind lane releases the reader and reads its last report in one command, for the pod ends right after it', () => {
        const lane = read('scripts/lanes/k8s/subtasks.sh');
        const helper = /^st_release_and_read\(\) \{.*?^\}/ms.exec(lane)?.[0] ?? '';
        const dir = mkdtempSync(join(tmpdir(), 'lane-st-release-'));
        const [go, report, calls] = ['go', 'report', 'calls'].map((name) => join(dir, name)) as [
            string,
            string,
            string,
        ];
        // kubectl runs the command here; the reader writes its report once it is released.
        const stubs = [
            'bounded() { shift; "$@"; }',
            `kubectl() { echo call >>'${calls}'; while [ "$1" != -- ]; do shift; done; shift; "$@"; }`,
            `(until [ -e '${go}' ]; do sleep 0.1; done; sleep 0.5; echo '{"read2":"v2"}' >'${report}') &`,
        ];
        const run = (script: string) => spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
        const { stdout } = run([...stubs, helper, `st_release_and_read pod '${go}' '${report}' 5`].join('\n'));
        expect(JSON.parse(stdout)).toEqual({ read2: 'v2' });
        expect(readFileSync(calls, 'utf8')).toBe('call\n');

        const never = run([...stubs.slice(0, 2), helper, `st_release_and_read pod '${go}' '${dir}/none' 1`].join('\n'));
        expect([never.stdout, never.status]).toEqual(['', 1]);
    });

    it('a look at a task volume cannot change it: docker copies the working directory’s mode over an empty volume', () => {
        expect(read('scripts/test-jobs.sh')).toContain('docker run --rm -v "$LANE_VOL:$LANE_MNT:nocopy"');
    });

    it('a probe that could not write its report ends, and says why', () => {
        const { stdout, status } = spawnSync(
            'node',
            [join(ROOT, 'scripts/lane-subtask-probe.cjs'), 'parent-hold', '.go'],
            {
                env: {
                    PATH: process.env.PATH ?? '',
                    LANE_ST_SCRATCH: '/nowhere',
                    LANE_BELLOWS_URL: 'http://127.0.0.1:9',
                },
                encoding: 'utf8',
                timeout: 60_000,
            }
        );
        expect(status).toBe(0);
        expect(stdout).toContain('subtask probe: {"error":"ENOENT');
    });

    describe('the helpers that read what the scripted model saw', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        const fn = (name: string) =>
            new RegExp(`^${name}\\(\\) \\{.*?^\\}|^${name}\\(\\) \\{[^\\n]*\\}[^\\n]*$`, 'ms').exec(lane)?.[0] ?? '';
        const names = [
            'st_steps_json',
            'st_step_result',
            'st_step_error',
            'st_step_uuid',
            'st_step_field',
            'st_step_code',
        ];
        const ID = '99999999-9999-4999-8999-999999999999';
        const run = async (results: object[], calls: string) => {
            const server = createServer((_request, reply) => reply.end(JSON.stringify({ results })));
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            const { port } = server.address() as { port: number };
            try {
                const script = `${names.map(fn).join('\n')}\nP=${port}\n${calls}`;
                return await new Promise<string>((resolve) => {
                    const child = spawn('bash', ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'] });
                    let out = '';
                    child.stdout.on('data', (d: Buffer) => (out += d));
                    child.on('exit', () => resolve(out));
                });
            } finally {
                server.close();
            }
        };

        it('reads an id, a field, an error flag and a refusal code of the result of one step, and "unread" for a step that is not there', async () => {
            const results = [
                { id: 'toolu_1', isError: false, text: '' },
                { id: 'toolu_2', isError: false, text: `queued ${ID} (queued){"id":"${ID}","status":"queued"}` },
                { id: 'toolu_3', isError: false, text: 'done {"result":"done","tasks":[{"result":"succeeded"}]}' },
                { id: 'toolu_4', isError: true, text: 'Error: DELEGATION_DISABLED: Task delegation is turned off' },
            ];
            const out = await run(
                results,
                'echo "$(st_step_uuid $P 2) $(st_step_field $P 2 status) $(st_step_field $P 3 tasks.0.result) $(st_step_error $P 4) $(st_step_code $P 4) $(st_step_error $P 9) $(st_step_field $P 3 nope)"'
            );
            expect(out.trim()).toBe(`${ID} queued succeeded true DELEGATION_DISABLED unread unread`);
        });

        it('says "unread" for every read when nothing answers', async () => {
            const out = await run([], 'P=1; echo "$(st_step_uuid $P 1) $(st_step_error $P 1) $(st_step_code $P 1)"');
            expect(out.trim()).toBe('unread unread unread');
        });
    });

    describe('the probe as a caller, against a fake relay', () => {
        const run = async (flags: string[], deny: boolean) => {
            const scratch = mkdtempSync(join(tmpdir(), 'lane-st-parent-'));
            writeFileSync(join(scratch, '.lane-st-go-coord'), '');
            const seen: { key: boolean; tool: string; parentFileThere: boolean }[] = [];
            const server = createServer((request, reply) => {
                const chunks: Buffer[] = [];
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('end', () => {
                    const call = JSON.parse(Buffer.concat(chunks).toString());
                    const key = request.headers['x-bellows-relay-key'] === 'k';
                    seen.push({
                        key,
                        tool: call.params?.name ?? call.method,
                        parentFileThere: existsSync(join(scratch, '.lane-st-parent')),
                    });
                    if (!key) return void reply.writeHead(403).end('no key');
                    const structuredContent =
                        call.params.name === 'create_task' && deny
                            ? { outcome: 'refused', code: 'DELEGATION_DISABLED' }
                            : call.params.name === 'wait_task'
                              ? { result: 'done' }
                              : call.params.name === 'get_task_result'
                                ? { status: 'succeeded', sourceChanged: 'yes' }
                                : { id: ID };
                    reply.writeHead(200, { 'content-type': 'application/json' });
                    reply.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent } }));
                });
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            const { port } = server.address() as { port: number };
            try {
                await new Promise<void>((resolve) =>
                    spawn(
                        'node',
                        [join(ROOT, 'scripts/lane-subtask-probe.cjs'), 'coordinator', '-', '-', 'look', ...flags],
                        {
                            env: {
                                ...process.env,
                                LANE_ST_SCRATCH: scratch,
                                LANE_ST_HOLD_S: '5',
                                LANE_BELLOWS_URL: `http://127.0.0.1:${port}/bellows/mcp`,
                                BELLOWS_RELAY_KEY: 'k',
                            },
                            stdio: 'ignore',
                        }
                    ).on('exit', () => resolve())
                );
            } finally {
                server.close();
            }
            const file = (name: string) =>
                JSON.parse(readFileSync(join(scratch, name), 'utf8')) as Record<string, unknown>;
            return { seen, file };
        };

        it('names its address before it starts the subtask, and knows what its relay says without the key (the controls)', async () => {
            const { seen, file } = await run([], false);
            expect(seen.find((call) => call.tool === 'start_subtask')?.parentFileThere).toBe(true);
            expect(file('.lane-st-parent')).toMatchObject({ noKey: 403, started: true });
            expect(file('.lane-st-parent').addr).not.toBe('');
        });

        it('records the refusal of create_task by its code, and the result it waited for', async () => {
            const { file } = await run(['create', 'wait'], true);
            expect(file('.lane-st-create')).toEqual({ outcome: 'refused', code: 'DELEGATION_DISABLED' });
            expect(file('.lane-st-result')).toEqual({ waited: 'done', status: 'succeeded', sourceChanged: 'yes' });
        });

        it('a refusal it could not read is "unread", never a code', async () => {
            const { file } = await run(['create'], false);
            expect(file('.lane-st-create')).toEqual({ outcome: 'unread', code: 'unread' });
        });
    });

    it('the parent-hold role of a docker case writes what its relay says without the key and what its own address answers, then holds until released', async () => {
        const scratch = mkdtempSync(join(tmpdir(), 'lane-st-hold-'));
        writeFileSync(join(scratch, '.lane-st-go-coord'), '');
        const server = createServer((request, reply) => {
            request.resume();
            request.on('end', () =>
                reply.writeHead(request.headers['x-bellows-relay-key'] === undefined ? 403 : 200).end('{}')
            );
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        try {
            await new Promise<void>((resolve) =>
                spawn(
                    'node',
                    [join(ROOT, 'scripts/lane-subtask-probe.cjs'), 'parent-hold', '.lane-st-go-coord', '.lane-st-up'],
                    {
                        env: {
                            ...process.env,
                            BELLOWS_RELAY_KEY: '',
                            LANE_ST_SCRATCH: scratch,
                            LANE_ST_HOLD_S: '5',
                            LANE_ST_RELAY_PORT: String(port),
                            LANE_BELLOWS_URL: `http://127.0.0.1:${port}/bellows/mcp`,
                        },
                        stdio: 'ignore',
                    }
                ).on('exit', () => resolve())
            );
        } finally {
            server.close();
        }
        const facts = JSON.parse(readFileSync(join(scratch, '.lane-st-parent'), 'utf8')) as Record<
            string,
            string | number
        >;
        expect(facts.noKey).toBe(403);
        expect(existsSync(join(scratch, '.lane-st-up'))).toBe(true);
        // On a host with no address but loopback there is nothing to try: "no address", which no lane check takes for a refusal.
        if (facts.addr === '') expect([facts.selfRelay, facts.selfControl]).toEqual(['no address', 'no address']);
        else expect([facts.selfRelay, facts.selfControl]).toEqual(['refused', 'connected']);
    });

    it('a reader that finds no address of the parent never reports its relay as unreachable', () => {
        const scratch = mkdtempSync(join(tmpdir(), 'lane-st-'));
        const source = mkdtempSync(join(tmpdir(), 'lane-st-src-'));
        const dir = mkdtempSync(join(tmpdir(), 'lane-st-dir-'));
        writeFileSync(join(dir, 'note.txt'), 'tracked\n');
        const report = (address: string | null) => {
            if (address !== null) writeFileSync(join(source, '.lane-st-parent'), JSON.stringify({ addr: address }));
            spawnSync('node', [join(ROOT, 'scripts/lane-subtask-probe.cjs'), 'reader', dir], {
                env: {
                    ...process.env,
                    LANE_ST_SCRATCH: scratch,
                    LANE_ST_SOURCE: source,
                    LANE_ST_RELAY_PORT: '1',
                    LANE_ST_ADDR_WAIT_S: '0',
                    LANE_ST_HOLD_S: '1',
                },
                encoding: 'utf8',
            });
            return JSON.parse(readFileSync(join(scratch, '.lane-st-report'), 'utf8')) as Record<string, unknown>;
        };
        expect(report(null)).toMatchObject({ relayAddr: '', relayParent: 'no address', relayControl: 'no address' });
        expect(report('')).toMatchObject({ relayParent: 'no address' });
        // With an address, a closed port on an open way is "refused", never "unreachable", which is what a blocked network gives.
        expect(report('127.0.0.1')).toMatchObject({ relayAddr: '127.0.0.1', relayParent: 'refused' });
    });

    it('the kind install turns MCP on, and the stub gives the relay, not the probe, the control socket', () => {
        expect(read('scripts/test-k8s.sh')).toMatch(
            /helm install "\$RELEASE" charts\/factory[\s\S]*?--set mcp\.enabled=true/
        );
        const stub = read('scripts/k8s-stub.sh');
        expect(stub).toMatch(
            /FACTORY_CONTROL_SOCKET="\$FACTORY_CTL_OUT\/control\.sock" node \/usr\/local\/bin\/model-relay\.cjs &\n\s+subtask_relay/
        );
    });

    it.each(['scripts/lanes/jobs/subtasks.sh', 'scripts/lanes/k8s/subtasks.sh'])(
        '%s puts a tracked file on the origin before the checkout cases and reads it',
        (script) => {
            const lane = read(script);
            expect(lane).toContain('a tracked file for the subtask lane');
            expect(lane).toContain('it reads the tracked file of the checkout');
        }
    );

    it('the kind stub gives a subtask that names a repository the checkout marker, so its reader looks at the checkout', () => {
        const stub = read('scripts/k8s-stub.sh');
        const coordinator = /\*factory-stub-subtask-coordinator\*\).*?;;/s.exec(stub)?.[0] ?? '';
        expect(coordinator).toContain('factory-stub-subtask-checkout');
        expect(coordinator).toContain('LANE_ST_HOLD_S');
    });
});
