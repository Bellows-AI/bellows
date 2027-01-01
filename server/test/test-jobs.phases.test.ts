import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
        expect(lane.match(/^ *st_drop_executors$/gm)).toHaveLength(8);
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
        expect(run('compose() { printf "%s\\n" 0; }', 'st_await_idle job 0').status).toBe(0);
    });

    it('releases the subtask’s step only once the stop marker is in its container, by the clock and not by a sleep', () => {
        const lane = read('scripts/lanes/jobs/subtasks.sh');
        expect(lane).toMatch(
            /st_await_stop "\$st_sub4" 60[\s\S]*?st_await_stop_marker "\$st_sub4" 60[\s\S]*?lane_use "\$st_sub4"\n +lane_touch \/task\/\.lane-st-go\n/
        );
        const between = lane.slice(
            lane.indexOf('st_await_stop "$st_sub4" 60'),
            lane.indexOf('st_await_stop_marker "$st_sub4" 60')
        );
        expect(between).not.toMatch(/\bsleep\b/);
        const helper = /^st_await_stop_marker\(\) \{.*?^\}/ms.exec(lane)?.[0] ?? '';
        expect(helper).toContain('/tmp/factory-stop');
        const run = (docker: string) =>
            spawnSync('bash', ['-c', `${docker}\n${helper}\nst_await_stop_marker job 2`], {
                env: { PATH: process.env.PATH ?? '' },
                encoding: 'utf8',
            }).status;
        expect(run('docker() { case "$1" in ps) echo c1 ;; exec) return 0 ;; esac; }')).toBe(0);
        // A marker that is never there, or a container that is not there, is a failure at the bound.
        expect(run('docker() { case "$1" in ps) echo c1 ;; exec) return 1 ;; esac; }')).toBe(1);
        expect(run('docker() { return 1; }')).toBe(1);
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
            'st_step_text',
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

        it('st_step_text gives the text of a refusal, and "unread" for a step that is not there', async () => {
            const results = [
                { id: 'toolu_1', isError: true, text: 'FORBIDDEN: A task may read only itself' },
                { id: 'toolu_2', isError: false, text: '' },
            ];
            const out = await run(results, 'echo "$(st_step_text $P 1)|$(st_step_text $P 2)|$(st_step_text $P 9)"');
            expect(out.trim()).toBe('FORBIDDEN: A task may read only itself||unread');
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

    describe('the probe as a caller of several tasks, against a fake relay', () => {
        const ID = '99999999-9999-4999-8999-999999999999';
        const OTHER_ID = '88888888-8888-4888-8888-888888888888';
        type Reply = { structuredContent?: Record<string, unknown>; isError?: boolean; text?: string } | 'rpc-error';
        const probe = async (
            argv: string[],
            respond: (tool: string, args: Record<string, unknown>) => Reply,
            before: (scratch: string) => void = () => {}
        ) => {
            const scratch = mkdtempSync(join(tmpdir(), 'lane-goal-'));
            before(scratch);
            const calls: { tool: string; args: Record<string, unknown> }[] = [];
            const server = createServer((request, reply) => {
                const chunks: Buffer[] = [];
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('end', () => {
                    const call = JSON.parse(Buffer.concat(chunks).toString());
                    const tool = call.params?.name ?? call.method;
                    calls.push({ tool, args: call.params?.arguments ?? {} });
                    const answer = respond(tool, call.params?.arguments ?? {});
                    reply.writeHead(200, { 'content-type': 'application/json' });
                    if (answer === 'rpc-error') {
                        return void reply.end(
                            JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rpc said no' } })
                        );
                    }
                    const content = answer.text === undefined ? undefined : [{ type: 'text', text: answer.text }];
                    reply.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ...answer, content } }));
                });
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            const { port } = server.address() as { port: number };
            try {
                const out = await new Promise<string>((resolve) => {
                    const child = spawn('node', [join(ROOT, 'scripts/lane-subtask-probe.cjs'), ...argv], {
                        env: {
                            ...process.env,
                            LANE_ST_SCRATCH: scratch,
                            LANE_ST_HOLD_S: '1',
                            LANE_BELLOWS_URL: `http://127.0.0.1:${port}/bellows/mcp`,
                        },
                        stdio: ['ignore', 'pipe', 'ignore'],
                    });
                    let text = '';
                    child.stdout.on('data', (d: Buffer) => (text += d));
                    child.on('exit', () => resolve(text));
                });
                return { out, calls, scratch };
            } finally {
                server.close();
            }
        };
        const goalLine = (out: string) =>
            JSON.parse(/goal probe: (.*)/.exec(out)?.[1] ?? 'null') as Record<string, unknown>;
        const created = (tool: string, args: Record<string, unknown>): Reply =>
            tool === 'create_task' ? { structuredContent: { id: args.repo === 'acme/api' ? OTHER_ID : ID } } : {};
        const QUESTIONS = (status: string) => ({
            structuredContent: { questions: [{ id: 'toolu_2', jobId: OTHER_ID, status, answerable: true }] },
        });

        it('the goal role starts two tasks and one wait, then answers, then reads, by what it finds', async () => {
            const first = await probe(['goal', 'acme/web', 'acme/api'], (tool, args) =>
                tool === 'await_children' ? { structuredContent: { result: 'waiting' } } : created(tool, args)
            );
            expect(first.calls.map((c) => c.tool)).toEqual(['create_task', 'create_task', 'await_children']);
            expect(first.calls.map((c) => c.args.repo)).toEqual(['acme/api', 'acme/web', undefined]);
            expect(first.calls[0]!.args.idempotencyKey).not.toBe(first.calls[1]!.args.idempotencyKey);
            expect(first.calls[2]!.args).toMatchObject({ requestIds: [OTHER_ID, ID] });
            // The commands carry the markers the kind stub acts on: the lead's names the sibling and its own repository.
            expect(first.calls[0]!.args.command).toContain('factory-stub-pinned-head factory-stub-ask-0');
            expect(first.calls[1]!.args.command).toContain(`factory-stub-subtask-sibling=${OTHER_ID},acme/api`);
            expect(first.calls[1]!.args.command).toContain('factory-stub-subtask-reponame=web');
            expect(first.calls[1]!.args.command).toContain('factory-stub-subtask-gated');
            expect(goalLine(first.out)).toMatchObject({ act: 'start' });
            const goal = readFileSync(join(first.scratch, '.lane-goal'), 'utf8');
            expect(goal).toContain(OTHER_ID);

            const files = (dir: string) => writeFileSync(join(dir, '.lane-goal'), goal);
            const answering = await probe(
                ['goal', 'acme/web', 'acme/api'],
                (tool) =>
                    tool === 'list_questions'
                        ? QUESTIONS('pending')
                        : tool === 'answer_question'
                          ? { structuredContent: { status: 'answered' } }
                          : {},
                files
            );
            const answer = answering.calls.find((c) => c.tool === 'answer_question');
            expect(answer?.args).toEqual({ jobId: OTHER_ID, questionId: 'toolu_2', answers: ['Blue'] });
            expect(answering.calls.map((c) => c.tool)).not.toContain('create_task');
            expect(goalLine(answering.out)).toMatchObject({ act: 'answer' });

            const reading = await probe(
                ['goal', 'acme/web', 'acme/api'],
                (tool) =>
                    tool === 'list_questions'
                        ? QUESTIONS('answered')
                        : tool === 'read_result'
                          ? { structuredContent: { status: 'succeeded', state: 'submitted' } }
                          : {},
                files
            );
            expect(reading.calls.filter((c) => c.tool === 'read_result').map((c) => c.args.requestId)).toEqual([
                OTHER_ID,
                ID,
            ]);
            expect(reading.calls.map((c) => c.tool)).not.toContain('answer_question');
            expect(goalLine(reading.out)).toMatchObject({ act: 'read', results: ['succeeded', 'succeeded'] });
        });

        it('with one repository the goal role starts one task that names it, waits, then reads', async () => {
            const first = await probe(['goal', 'acme/web'], (tool, args) =>
                tool === 'await_children' ? { structuredContent: { result: 'waiting' } } : created(tool, args)
            );
            expect(first.calls.map((c) => c.tool)).toEqual(['create_task', 'await_children']);
            expect(first.calls[0]!.args).toMatchObject({ repo: 'acme/web', executor: 'claude' });
            expect(first.calls[0]!.args.command).toContain('factory-stub-pinned-head');
            expect(first.calls[1]!.args).toMatchObject({ requestIds: [ID] });
            const goal = readFileSync(join(first.scratch, '.lane-goal'), 'utf8');
            const reading = await probe(
                ['goal', 'acme/web'],
                (tool) =>
                    tool === 'list_questions'
                        ? { structuredContent: { questions: [] } }
                        : { structuredContent: { status: 'succeeded' } },
                (dir) => writeFileSync(join(dir, '.lane-goal'), goal)
            );
            expect(goalLine(reading.out)).toMatchObject({ act: 'read', results: ['succeeded'] });
        });

        it('the goal role says error when the questions could not be read, never "none"', async () => {
            const goal = JSON.stringify({ ids: [ID] });
            const lane = (dir: string) => writeFileSync(join(dir, '.lane-goal'), goal);
            for (const reply of [
                'rpc-error',
                { isError: true, text: 'boom' },
                { structuredContent: { questions: 'no' } },
                {},
            ] as Reply[]) {
                const { out, calls } = await probe(['goal', 'acme/web'], () => reply, lane);
                expect(goalLine(out), JSON.stringify(reply)).toMatchObject({ act: 'error' });
                expect(calls.map((c) => c.tool)).not.toContain('read_result');
            }
            // A goal file that cannot be read is an error too, never the first run.
            const unreadable = await probe(
                ['goal', 'acme/web'],
                () => ({}),
                (dir) => writeFileSync(join(dir, '.lane-goal'), '{')
            );
            expect(goalLine(unreadable.out)).toMatchObject({ act: 'error' });
            expect(unreadable.calls).toEqual([]);
        });

        it('a gated caller starts nothing before it is released', async () => {
            const gated = await probe(
                ['coordinator', '-', '-', 'look', 'gated'],
                () => ({ structuredContent: { id: ID } }),
                (dir) => writeFileSync(join(dir, '.lane-st-go-coord'), '')
            );
            // Never released within the hold: the file that says it is up is there, the subtask is not started.
            expect(gated.calls.filter((c) => c.tool === 'start_subtask')).toEqual([]);
            expect(readFileSync(join(gated.scratch, '.lane-st-up'), 'utf8')).toBe('up\n');
            expect(readFileSync(join(gated.scratch, '.lane-st-parent'), 'utf8')).toBe('{}\n');
            const released = await probe(
                ['coordinator', '-', '-', 'look', 'gated'],
                () => ({ structuredContent: { id: ID } }),
                (dir) => writeFileSync(join(dir, '.lane-st-go-start'), '')
            );
            expect(released.calls.filter((c) => c.tool === 'start_subtask')).toHaveLength(1);
        });

        const refusalRun = (reply: (tool: string) => Reply) =>
            probe(
                ['coordinator', '-', '-', 'look', `refusals=${OTHER_ID},acme/api`],
                (tool) => (tool === 'start_subtask' ? { structuredContent: { id: ID } } : reply(tool)),
                (dir) => writeFileSync(join(dir, '.lane-st-go-coord'), '')
            );

        it('records the text of a refused create and of a refused sibling', async () => {
            const { scratch, calls } = await refusalRun((tool) => ({
                isError: true,
                text: tool === 'get_task' ? 'FORBIDDEN: sibling' : 'FORBIDDEN: elsewhere',
            }));
            expect(calls.find((c) => c.tool === 'get_task')?.args).toEqual({ taskId: OTHER_ID });
            expect(calls.find((c) => c.tool === 'create_task')?.args).toMatchObject({ repo: 'acme/api' });
            expect(JSON.parse(readFileSync(join(scratch, '.lane-st-refused'), 'utf8'))).toEqual({
                sibling: { error: true, text: 'FORBIDDEN: sibling' },
                create: { error: true, text: 'FORBIDDEN: elsewhere' },
            });
        });

        it('a refusal it could not read has an empty text', async () => {
            const { scratch } = await refusalRun(() => ({}));
            const refused = JSON.parse(readFileSync(join(scratch, '.lane-st-refused'), 'utf8'));
            expect(refused).toEqual({ sibling: { error: false, text: '' }, create: { error: false, text: '' } });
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

    it('the kind stub turns its gated and sibling markers into the two flags of the probe', () => {
        const coordinator = /\*factory-stub-subtask-coordinator\*\).*?;;/s.exec(read('scripts/k8s-stub.sh'))?.[0] ?? '';
        expect(coordinator).toMatch(/factory-stub-subtask-gated[^\n]*\n?[^\n]*subtask_flags="\$subtask_flags gated"/);
        expect(coordinator).toContain('factory-stub-subtask-sibling');
        expect(coordinator).toContain('refusals=$subtask_sibling');
    });

    it('the kind stub gives a subtask that names a repository the checkout marker, so its reader looks at the checkout', () => {
        const stub = read('scripts/k8s-stub.sh');
        const coordinator = /\*factory-stub-subtask-coordinator\*\).*?;;/s.exec(stub)?.[0] ?? '';
        expect(coordinator).toContain('factory-stub-subtask-checkout');
        expect(coordinator).toContain('LANE_ST_HOLD_S');
    });

    describe('the goal and own cases of the docker lane', () => {
        const LANE = 'scripts/lanes/jobs/subtasks.sh';
        const lane = read(LANE);
        const fn = (name: string, text = lane) =>
            new RegExp(`^${name}\\(\\) \\{.*?^\\}|^${name}\\(\\) \\{[^\\n]*\\}[^\\n]*$`, 'ms').exec(text)?.[0] ?? '';
        /** The board's own sentence for a create in another repository, read from its source: the lanes must match it word for word. */
        const ownRepositoryMessage = (own: string): string => {
            const source = read('server/src/routes/jobs/job-handlers-subtask.ts');
            const template = /ownRepositoryMessage = \(own: string\): string =>\s*`([^`]*)`/.exec(source)?.[1] ?? '';
            expect(template).toContain('${own}');
            return template.replace('${own}', own);
        };
        const bash = (script: string, env: Record<string, string> = {}) =>
            spawnSync('bash', ['-c', script], {
                cwd: ROOT,
                env: { PATH: process.env.PATH ?? '', ...env },
                encoding: 'utf8',
            });

        it('st_revision and st_origin_ref are "unread" when nothing is recorded or the read fails', () => {
            const helpers = ['st_is_sha', 'st_revision', 'st_origin_ref'].map((name) => fn(name)).join('\n');
            expect(helpers).toContain('st_origin_ref()');
            const SHA = 'a'.repeat(40);
            const out = (stubs: string, call: string) => bash(`${stubs}\n${helpers}\n${call}`).stdout;
            // Nothing recorded (the database answers "unread" for an empty value), and a read that fails.
            expect(out('st_psql() { printf unread; }', 'st_revision job 1')).toBe('unread');
            expect(out('st_psql() { printf "not-a-sha"; }', 'st_revision job 1')).toBe('unread');
            // One read at least: a limit that has passed before the first look (the clock counts whole seconds) is no "unread".
            expect(out(`st_psql() { printf ${SHA}; }`, 'st_revision job 0')).toBe(SHA);
            const origin = (answer: string) => `lane_origin() { shift; ${answer}; }\nlane_run() { :; }`;
            expect(out(origin('return 1'), 'st_origin_ref some/repo refs/heads/main')).toBe('unread');
            expect(out(origin('printf ""'), 'st_origin_ref some/repo refs/heads/main')).toBe('unread');
            expect(out(origin('printf "refs/heads/main\\n"'), 'st_origin_ref some/repo refs/heads/main')).toBe(
                'unread'
            );
            expect(out(origin(`printf ${SHA}`), 'st_origin_ref some/repo refs/heads/main')).toBe(SHA);
        });

        it('the origin declares a gate only when its .bellows.yaml lists one, and an unreadable origin is "unread"', () => {
            const helpers = [fn('st_gates_of'), fn('st_origin_declares_gate')].join('\n');
            const judge = (lane_origin: string) =>
                bash(
                    `lane_origin() { ${lane_origin}; }\nlane_run() { :; }\n${helpers}\nst_origin_declares_gate some/repo`
                ).stdout;
            const file = (text: string) => `printf 'present\\n%s' '${text}'`;
            expect(judge(file('environment:\n    image: node:24\n    setup: npm ci'))).toBe('no');
            expect(
                judge(
                    file(
                        'environment:\n    image: node:24\n    gates:\n        - name: unit\n          command: npm test'
                    )
                )
            ).toBe('yes: unit');
            expect(judge(file('gates:\n    - name: a\n    - name: b'))).toBe('yes: a, b');
            expect(judge('printf absent')).toBe('no');
            expect(judge('printf present')).toBe('no');
            expect(judge('return 1')).toBe('unread');
            expect(judge('printf unread')).toBe('unread');
            // A read that failed half way, or a file that is not a plan, is not "no gate".
            expect(judge(file('unread'))).toBe('unread');
            expect(judge(file('a: [unclosed'))).toBe('unread');
        });

        it('the refused create passes only as an error with the sentence, and fails when the call came back or was not read', async () => {
            const sentence = `FORBIDDEN: ${ownRepositoryMessage('factory-smoke/demo')}`;
            const helpers = [
                'st_steps_json',
                'st_step_result',
                'st_step_error',
                'st_step_text',
                'st_own_repo_text',
                'st_check_refusal',
            ]
                .map((name) => fn(name))
                .join('\n');
            const judge = async (results: object[] | null, step = 5) => {
                const server = createServer((_request, reply) => {
                    if (results === null) return void reply.destroy();
                    reply.end(JSON.stringify({ results }));
                });
                await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
                const { port } = server.address() as { port: number };
                try {
                    const script = `ok() { echo "ok $1"; }\nbad() { echo "bad $1"; }\nst_evidence() { :; }\n${helpers}\nst_check_refusal name ${port} ${step} "$(st_own_repo_text factory-smoke/demo)"`;
                    // Asynchronous: the fake board answers from this process, which a synchronous spawn would block.
                    return await new Promise<string>((resolve) => {
                        const child = spawn('bash', ['-c', script], {
                            env: { PATH: process.env.PATH ?? '' },
                            stdio: ['ignore', 'pipe', 'ignore'],
                        });
                        let out = '';
                        child.stdout.on('data', (d: Buffer) => (out += d));
                        child.on('exit', () => resolve(out.trim()));
                    });
                } finally {
                    server.close();
                }
            };
            expect(await judge([{ id: 'toolu_5', isError: true, text: `Error: ${sentence} (more)` }])).toBe('ok name');
            // The create came back: no refusal at all.
            expect(await judge([{ id: 'toolu_5', isError: false, text: '{"id":"x"}' }])).toMatch(/^bad name/);
            // An error with another sentence is another refusal.
            expect(await judge([{ id: 'toolu_5', isError: true, text: 'FORBIDDEN: nope' }])).toMatch(/^bad name/);
            expect(await judge([{ id: 'toolu_5', isError: true, text: 'DELEGATION_DISABLED: nope' }])).toMatch(
                /^bad name/
            );
            // Not read: no step, no answer at all.
            expect(await judge([])).toMatch(/^bad name/);
            expect(await judge(null)).toMatch(/^bad name/);
        });

        it('the scripts of both cases, played against the scripted model, call the tools in this order', async () => {
            const helpers = lane.slice(
                lane.indexOf('st_json() {'),
                lane.indexOf('if ! docker image inspect "$ST_IMAGE"')
            );
            const cases = ['st_own_case', 'st_goal_case']
                .map((name) => new RegExp(`^    ${name}\\(\\) \\{.*?^    \\}$`, 'ms').exec(lane)?.[0] ?? '')
                .join('\n');
            const dir = mkdtempSync(join(tmpdir(), 'lane-scripts-'));
            const script = [
                'SMOKE_REPO=factory-smoke/demo; ST_REPO_NAME=demo; ST_NAME2=second; ST_TAG=t; work=' + dir,
                helpers,
                `st_model() { printf '%s' "$2" >"${dir}/$1.json"; st_fake_pid=0; st_fake_port=1; }`,
                'st_executor() { :; }',
                'st_coordinator() { :; }',
                'st_task() { :; }',
                'st_case_end() { :; }',
                'st_origin_ref() { printf unread; }',
                'lane_is_uuid() { return 1; }',
                'bad() { :; }',
                cases,
                'st_own_case',
                'st_goal_case',
            ].join('\n');
            const ran = bash(script);
            expect(ran.status, ran.stderr).toBe(0);
            const scripts = (label: string) =>
                JSON.parse(readFileSync(join(dir, `${label}.json`), 'utf8')) as {
                    tool: string;
                    input: Record<string, unknown>;
                }[];
            const B = 'mcp__bellows__';
            const SECOND = 'factory-smoke/second';
            const expected: Record<string, { tools: string[]; refs: Record<number, number[]> }> = {
                'coord-goal': {
                    tools: [
                        'ToolSearch',
                        `${B}create_task`,
                        `${B}create_task`,
                        `${B}await_children`,
                        'LaneEndTurn',
                        `${B}list_questions`,
                        `${B}answer_question`,
                        'LaneEndTurn',
                        `${B}read_result`,
                        `${B}read_result`,
                    ],
                    refs: { 4: [2, 3], 6: [2], 7: [2], 9: [2], 10: [3] },
                },
                'lead-goal': {
                    tools: [
                        'ToolSearch',
                        'Bash',
                        `${B}start_subtask`,
                        `${B}get_task`,
                        `${B}create_task`,
                        'Bash',
                        `${B}wait_task`,
                        `${B}get_task_result`,
                    ],
                    refs: { 4: [2], 7: [3], 8: [3] },
                },
                'other-goal': { tools: ['Bash', 'AskUserQuestion'], refs: {} },
                'parent-own': {
                    tools: [
                        'Bash',
                        'ToolSearch',
                        `${B}create_task`,
                        `${B}await_children`,
                        'LaneEndTurn',
                        'Bash',
                        `${B}read_result`,
                    ],
                    refs: { 4: [3], 7: [3] },
                },
                'child-own': { tools: ['Bash'], refs: {} },
                'reader-goal': { tools: ['Bash'], refs: {} },
            };
            for (const [label, want] of Object.entries(expected)) {
                const steps = scripts(label);
                expect(
                    steps.map((step) => step.tool),
                    label
                ).toEqual(want.tools);
                for (const [at, targets] of Object.entries(want.refs)) {
                    const found = [...JSON.stringify(steps[Number(at) - 1]!.input).matchAll(/\{\{uuid:(\d+)\}\}/g)].map(
                        (m) => Number(m[1])
                    );
                    expect(found, `${label} step ${at}`).toEqual(targets);
                }
            }
            // What the references point at, and what the answer of the coordinator names.
            const coordinator = scripts('coord-goal');
            expect(coordinator[1]!.input).toMatchObject({ repo: SECOND });
            expect(coordinator[2]!.input).toMatchObject({ repo: 'factory-smoke/demo' });
            expect(coordinator[6]!.input).toMatchObject({ questionId: 'toolu_2', answers: ['Blue'] });
            expect(scripts('other-goal')[1]!.input).toHaveProperty('questions');
            expect(scripts('parent-own')[2]!.input).toMatchObject({ repo: 'factory-smoke/demo' });
            expect(scripts('lead-goal')[4]!.input).toMatchObject({ repo: SECOND });

            // Played against the endpoint: once with the tool search the CLI offers, once with every tool listed.
            const { createFakeModelEndpoint } = (await import(
                pathToFileURL(join(ROOT, 'scripts/fake-model-endpoint.mjs')).href
            )) as {
                createFakeModelEndpoint: (options: object) => {
                    listen: (port: number, host: string) => Promise<number>;
                    close: () => Promise<void>;
                };
            };
            const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
            const play = async (steps: { tool: string; input: object }[], listed: string[]) => {
                const endpoint = createFakeModelEndpoint({ steps });
                const port = await endpoint.listen(0, '127.0.0.1');
                const messages: unknown[] = [];
                const calls: { id: string; name: string; input: unknown }[] = [];
                try {
                    for (let request = 1; request <= steps.length + 1; request++) {
                        const answer = (await (
                            await fetch(`http://127.0.0.1:${port}/v1/messages?beta=true`, {
                                method: 'POST',
                                body: JSON.stringify({
                                    stream: false,
                                    tools: listed.map((name) => ({ name })),
                                    messages,
                                }),
                            })
                        ).json()) as {
                            stop_reason: string;
                            content: { id?: string; name?: string; input?: unknown; text?: string }[];
                        };
                        const block = answer.content[0]!;
                        if (answer.stop_reason !== 'tool_use') {
                            expect(block.text === 'done' || block.text?.startsWith('missing tool LaneEndTurn')).toBe(
                                true
                            );
                            if (block.text === 'done') break;
                            continue;
                        }
                        calls.push({ id: block.id!, name: block.name!, input: block.input });
                        const n = Number(block.id!.replace('toolu_', ''));
                        messages.push({
                            role: 'user',
                            content: [
                                {
                                    type: 'tool_result',
                                    tool_use_id: block.id,
                                    content: [{ type: 'text', text: `ok ${uuid(n)}` }],
                                },
                            ],
                        });
                    }
                } finally {
                    await endpoint.close();
                }
                return calls;
            };
            for (const [label, want] of Object.entries(expected)) {
                const steps = scripts(label);
                const board = [...new Set(want.tools.filter((tool) => tool.startsWith(B)))];
                for (const withSearch of [true, false]) {
                    const calls = await play(steps, [
                        'Bash',
                        'AskUserQuestion',
                        ...(withSearch ? ['ToolSearch'] : []),
                        ...board,
                    ]);
                    const wantCalls = want.tools
                        .map((tool, index) => ({ tool, id: `toolu_${index + 1}` }))
                        .filter(({ tool }) => tool !== 'LaneEndTurn' && (withSearch || tool !== 'ToolSearch'));
                    expect(
                        calls.map((call) => [call.id, call.name]),
                        `${label} ${withSearch ? 'with' : 'without'} a search`
                    ).toEqual(wantCalls.map(({ id, tool }) => [id, tool]));
                    for (const call of calls) {
                        const step = steps[Number(call.id.replace('toolu_', '')) - 1]!;
                        const resolved = JSON.stringify(step.input).replace(/\{\{uuid:(\d+)\}\}/g, (_m, n) =>
                            uuid(Number(n))
                        );
                        expect(JSON.stringify(call.input), `${label} ${call.id}`).toBe(resolved);
                    }
                }
            }
        });

        it('each case stops what it started on every way out', () => {
            for (const name of ['st_own_case', 'st_goal_case']) {
                const body = new RegExp(`^    ${name}\\(\\) \\{.*?^    \\}$`, 'ms').exec(lane)?.[0] ?? '';
                expect(body, name).not.toBe('');
                // Every `return` of a case is preceded by st_case_end on the same line or the line before it.
                const lines = body.split('\n');
                lines.forEach((line, index) => {
                    if (!/\breturn\b/.test(line)) return;
                    expect(`${lines[index - 1] ?? ''}\n${line}`, `${name}: ${line.trim()}`).toContain('st_case_end');
                });
                expect(body.trimEnd().split('\n').at(-2)).toContain('st_case_end');
            }
            const end = fn('st_case_end');
            expect(end).toContain('"/api/jobs/$root/stop"');
            expect(end).toContain('st_await_idle');
            expect(end).toContain('lane_endpoint_stop');
            expect(end).toContain('st_drop_executors');
        });

        it('every table and column the SQL of the two lane files names is in the migrations', () => {
            const schema = new Map<string, Set<string>>();
            const files = readdirSync(join(ROOT, 'server/migrations'))
                .filter((name) => name.endsWith('.sql'))
                .sort();
            const CONSTRAINT = /^(primary|foreign|unique|check|constraint|exclude|like)\b/i;
            for (const name of files) {
                const sqlText = read(`server/migrations/${name}`).replace(/--[^\n]*/g, '');
                for (const match of sqlText.matchAll(/create table(?: if not exists)? (\w+) \(/gi)) {
                    // The body ends at the parenthesis that closes the one the statement opened.
                    let depth = 1;
                    let at = match.index + match[0].length;
                    while (depth > 0 && at < sqlText.length) {
                        if (sqlText[at] === '(') depth++;
                        else if (sqlText[at] === ')') depth--;
                        at++;
                    }
                    const body = sqlText.slice(match.index + match[0].length, at - 1);
                    const columns = schema.get(match[1]!) ?? new Set<string>();
                    for (const line of body.split('\n')) {
                        const word = /^\s+(\w+)\s/.exec(line)?.[1];
                        if (word && !CONSTRAINT.test(word)) columns.add(word);
                    }
                    schema.set(match[1]!, columns);
                }
                for (const match of sqlText.matchAll(/alter table(?: only)?(?: if exists)? (\w+)([^;]*);/gi)) {
                    const columns = schema.get(match[1]!) ?? new Set<string>();
                    for (const add of match[2]!.matchAll(/add column(?: if not exists)? (\w+)/gi)) columns.add(add[1]!);
                    for (const drop of match[2]!.matchAll(/drop column(?: if exists)? (\w+)/gi))
                        columns.delete(drop[1]!);
                    for (const rename of match[2]!.matchAll(/rename column (\w+) to (\w+)/gi)) {
                        columns.delete(rename[1]!);
                        columns.add(rename[2]!);
                    }
                    schema.set(match[1]!, columns);
                }
            }
            expect(schema.get('job_question')?.has('asked_at')).toBe(true);
            expect(schema.get('job')?.size).toBeGreaterThan(20);
            const WORDS = new Set(
                'x select from where and or not in is like null order by limit offset join on as count distinct string_agg now insert into values conflict do nothing true false text group having desc asc'.split(
                    ' '
                )
            );
            const problems: string[] = [];
            let judged = 0;
            for (const file of [LANE, 'scripts/lanes/k8s/subtasks.sh']) {
                for (const line of read(file).split('\n')) {
                    const start = /"(select |insert into )/.exec(line);
                    if (!start) continue;
                    const rest = line.slice(start.index + 1);
                    const end = rest.search(/(?<!\\)"/);
                    let query = end < 0 ? rest : rest.slice(0, end);
                    query = query
                        .replace(/\$\{[^}]*\}|\$\([^)]*\)?|\$\w+/g, 'x')
                        .replace(/'[^']*'/g, "'s'")
                        .replace(/::\w+/g, '');
                    const tables = new Map<string, string>();
                    for (const match of query.matchAll(
                        /\b(?:from|join|update|into)\s+(\w+)(?:\s+(?!(?:join|where|on|order|group|limit|values|and|or)\b)(\w+))?/gi
                    )) {
                        tables.set(match[1]!, match[1]!);
                        if (match[2]) tables.set(match[2], match[1]!);
                    }
                    if (tables.size === 0) continue;
                    judged++;
                    for (const table of new Set(tables.values())) {
                        if (!schema.has(table)) problems.push(`${file}: no table ${table}: ${query.slice(0, 80)}`);
                    }
                    const known = (column: string, among: string[]) =>
                        among.some((table) => schema.get(table)?.has(column));
                    const all = [...new Set(tables.values())];
                    for (const match of query
                        .replace(/'s'/g, ' ')
                        .matchAll(/(?<![\w'])(?:(\w+)\.)?([a-z_][a-z_0-9]*)\b(?!\s*\()/g)) {
                        const [, qualifier, word] = match;
                        if (!qualifier && (WORDS.has(word!) || tables.has(word!))) continue;
                        const among = qualifier ? [tables.get(qualifier) ?? qualifier] : all;
                        if (!known(word!, among))
                            problems.push(
                                `${file}: no column ${qualifier ? `${qualifier}.` : ''}${word}: ${query.slice(0, 80)}`
                            );
                    }
                }
            }
            expect(judged).toBeGreaterThan(30);
            expect(problems).toEqual([]);
        });

        it('both lanes name the same checks for both cases, leaving out names that only a failure branch reports', () => {
            // A name counts where a check can pass with it: an occurrence right after `bad ` is a failure branch.
            const names = (file: string) =>
                new Set(
                    [...read(file).matchAll(/(?<!bad )'(subtasks: (?:goal|own): [^']*)'/g)].map(
                        (match) => match[1] as string
                    )
                );
            const docker = names(LANE);
            const kind = names('scripts/lanes/k8s/subtasks.sh');
            // What only one executor can say: docker reads the steps of its scripted model, kind the lines of the stub.
            const dockerOnly = new Set<string>();
            const kindOnly = new Set<string>();
            expect([...docker].filter((name) => !kind.has(name) && !dockerOnly.has(name))).toEqual([]);
            expect([...kind].filter((name) => !docker.has(name) && !kindOnly.has(name))).toEqual([]);
            expect(docker.size).toBeGreaterThan(60);
        });

        it('the kind lane releases the task that asks only after the other one settled', () => {
            const kindLane = read('scripts/lanes/k8s/subtasks.sh');
            const goal = /^st_goal_case\(\) \{.*?^\}$/ms.exec(kindLane)?.[0] ?? '';
            expect(goal).not.toBe('');
            const settled = goal.indexOf("'subtasks: goal: lead settles'");
            const released = goal.indexOf(
                "touch /task/.lane-st-go-start >/dev/null; then\n        bad 'subtasks: goal: the second task ran its first step'"
            );
            expect(settled).toBeGreaterThan(0);
            expect(released).toBeGreaterThan(settled);
            // Lead is released first, by its own pod's file, and only the second task's pod after it.
            expect(goal.indexOf('"$lead_pod" touch /task/.lane-st-go-start')).toBeLessThan(settled);
        });

        it('the kind lane releases the holds of the agents around the stop, and reads the tasks of the case by its root', () => {
            const end = fn('st_case_end', read('scripts/lanes/k8s/subtasks.sh'));
            expect(end).toMatch(/st_release_holds\n[^\n]*\/stop"[^\n]*\n\s+st_release_holds/);
            expect(end).toContain('with recursive');
            expect(end).not.toContain('at once');
            const release = fn('st_release_holds', read('scripts/lanes/k8s/subtasks.sh'));
            for (const file of ['.lane-st-go', '.lane-st-go-start', '.lane-st-go-parent', '.lane-st-go-coord']) {
                expect(release).toContain(file);
            }
        });

        it('the kind lane judges a refusal only as an error that holds the sentence', () => {
            const kindLane = read('scripts/lanes/k8s/subtasks.sh');
            const helper = fn('st_check_refused', kindLane);
            expect(helper).not.toBe('');
            const judge = (json: string) =>
                bash(
                    `ok() { echo "ok $1"; }\nbad() { echo "bad $1"; }\n${helper}\nst_check_refused name '${json}' 'the sentence'`
                ).stdout.trim();
            expect(judge('{"error":true,"text":"FORBIDDEN: the sentence, more"}')).toBe('ok name');
            expect(judge('{"error":false,"text":""}')).toMatch(/^bad name/);
            expect(judge('{"error":true,"text":""}')).toMatch(/^bad name/);
            expect(judge('{"error":true,"text":"another"}')).toMatch(/^bad name/);
            expect(judge('unread')).toMatch(/^bad name/);
        });

        it('the end of a case reads its tasks by the root, releases every hold including the sibling file, and keeps the known ids when that read fails', () => {
            const helpers = ['st_known', 'st_release_holds', 'st_case_end'].map((name) => fn(name)).join('\n');
            const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
            const [root, known, below] = [uuid(1), uuid(2), uuid(3)];
            const run = (listing: string) => {
                const dir = mkdtempSync(join(tmpdir(), 'lane-end-'));
                const script = [
                    `work=${dir}; ST_CASE_IDS=' ${known}'`,
                    'lane_is_uuid() { [[ $1 =~ ^[0-9a-f-]{36}$ ]]; }',
                    `st_psql() { case "$1" in with*) ${listing} ;; *) printf 1 ;; esac; }`,
                    'lane_use() { echo "use $1" >>"$work/log"; }',
                    'lane_run() { echo "run $1" >>"$work/log"; }',
                    'api() { echo "api $1 $2" >>"$work/log"; }',
                    'st_await_idle() { echo "idle $1" >>"$work/log"; }',
                    'lane_endpoint_stop() { echo "model $1" >>"$work/log"; }',
                    'st_drop_executors() { echo dropped >>"$work/log"; }',
                    helpers,
                    `st_case_end ${root} 77`,
                    'cat "$work/log"',
                ].join('\n');
                return bash(script).stdout;
            };
            const found = run(`printf '%s\\n%s\\n%s' ${root} ${known} ${below}`);
            expect(found).toContain(`use ${below}`);
            expect(found).toContain(`api POST /api/jobs/${root}/stop`);
            expect(found).toContain('.lane-goal-sibling');
            expect(found).toContain(`idle ${below}`);
            expect(found).toContain('model 77');
            expect(found).toContain('dropped');
            // The read failed: what was known stays, and the case still stops and ends.
            const failed = run('printf unread');
            expect(failed).toContain(`use ${known}`);
            expect(failed).not.toContain(`use ${below}`);
            expect(failed).toContain(`api POST /api/jobs/${root}/stop`);
        });

        it('the finish-gate and subtasks phases build the gh stand-in image with one helper', () => {
            const jobs = read('scripts/test-jobs.sh');
            expect(jobs).toContain('lane_gh_image() {');
            expect(jobs.match(/docker build/g)?.length).toBeGreaterThan(0);
            expect(read('scripts/lanes/jobs/finish-gate.sh')).toContain('lane_gh_image "$cli-executor" "$image"');
            expect(read('scripts/lanes/jobs/finish-gate.sh')).not.toMatch(/fg_image|COPY lane-gh\.sh/);
            expect(lane).toContain('lane_gh_image "$ST_IMAGE" "$IMAGE_FINISH-claude"');
            expect(lane).not.toContain('COPY lane-gh.sh');
        });

        it('both lanes match the board’s own sentence for another repository', async () => {
            expect(read('server/src/routes/route-guards.ts')).toContain(
                "export const TASK_SCOPE_MESSAGE = 'A task may read only itself and the tasks it started.';"
            );
            for (const file of [LANE, 'scripts/lanes/k8s/subtasks.sh']) {
                const text = read(file);
                const out = bash(`${fn('st_own_repo_text', text)}\nst_own_repo_text factory-smoke/demo`).stdout;
                expect(out, file).toBe(`FORBIDDEN: ${ownRepositoryMessage('factory-smoke/demo')}`);
                expect(text, file).toContain("ST_SIBLING_TEXT='A task may read only itself and the tasks it started.'");
            }
        });
    });
});
