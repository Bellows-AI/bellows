import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
    SUPERVISOR_ORPHAN_MIN_MS,
    SUPERVISOR_REBIND_GRACE_MS,
    SUPERVISOR_STEP_WAIT_MS,
} from '../src/supervisor-contract.js';
import { REPO_ROOT, readLaneScript, readRepoFile } from './fixtures/repo-files.js';
import { killLiveChildren, runAsync } from './fixtures/run-async.js';

describe('kind lane argument validation', () => {
    it.each([
        ['--cluster', '--phase', 'typo'],
        ['--cluster', '--phase'],
        ['--cluster', '--phase', 'smoke,typo'],
        ['--cluster', '--phase', 'smoke,'],
        ['--cluster', '--phase', 'smoke,all'],
        ['--cluster', '--phase', 'drain,smoke'],
        ['--cluster', '--phase', 'smoke,replicas'],
        ['--cluster', '--phase', 'smoke,bench'],
        ['--phase', 'recovery'],
        ['--phase', 'all'],
        ['--netpol', '--phase', 'recovery'],
        ['--netpol', '--cluster'],
        ['--unknown'],
    ])('refuses %j before starting any lane', async (...args) => {
        const result = await runAsync('bash', ['scripts/test-k8s.sh', ...args], { cwd: REPO_ROOT });
        expect(result.status).toBe(2);
        expect(result.stdout).not.toContain('# chart');
        expect(result.stderr).toBe('');
    });

    // scripts/test-k8s.sh calls `dirname` before it parses an argument. The shim waits for a barrier file the
    // test creates from a timer: a blocked event loop (spawnSync) cannot create it in time and logs `late`.
    it('refuses arguments without blocking the worker', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'k8s-lane-barrier-'));
        stubDirs.push(dir);
        const realDirname = execFileSync('sh', ['-c', 'command -v dirname'], { encoding: 'utf8' }).trim();
        const barrier = join(dir, 'barrier');
        const log = join(dir, 'probe.log');
        writeFileSync(
            join(dir, 'dirname'),
            `#!/bin/sh
i=0
while [ "$i" -lt 40 ] && [ ! -e "$PROBE_BARRIER" ]; do
    node -e 'setTimeout(() => {}, 50)'
    i=$((i + 1))
done
if [ -e "$PROBE_BARRIER" ]; then echo seen >>"$PROBE_LOG"; else echo late >>"$PROBE_LOG"; fi
exec ${JSON.stringify(realDirname)} "$@"
`
        );
        chmodSync(join(dir, 'dirname'), 0o755);
        const pending = runAsync('bash', ['scripts/test-k8s.sh', '--unknown'], {
            cwd: REPO_ROOT,
            env: {
                ...process.env,
                PATH: `${dir}:${process.env.PATH ?? ''}`,
                PROBE_BARRIER: barrier,
                PROBE_LOG: log,
            },
        });
        setTimeout(() => writeFileSync(barrier, ''), 0);
        const result = await pending;
        expect(readFileSync(log, 'utf8').trim()).toBe('seen');
        expect(result.status).toBe(2);
    });

    it.each([
        ['all', 'smoke', true],
        ['smoke', 'smoke', true],
        ['smoke,credential-canary', 'credential-canary', true],
        ['smoke,credential-canary', 'smoke', true],
        ['smoke,credential-canary', 'control', false],
        ['opencode-gateway,smoke', 'claude-gateway', false],
    ])('with --phase %s, selects %s: %s', async (phase, name, selected) => {
        const fn = /^selected_phase\(\) \{.*\}$/m.exec(readRepoFile('scripts/test-k8s.sh'))![0];
        const result = await runAsync('bash', ['-c', `PHASE=$1; ${fn}\nselected_phase "$2"`, 'sh', phase, name]);
        expect(result.status).toBe(selected ? 0 : 1);
    });

    it('skips the offline chart checks when phases are named, and still resolves the collector image it pushes', () => {
        const script = readRepoFile('scripts/test-k8s.sh');
        const guard = script.indexOf('if [ "$MODE" != --cluster ] || [ "$PHASE" = all ]; then\n');
        const end = script.indexOf('\nfi # chart\n');
        expect(guard).toBeGreaterThan(-1);
        expect(script.indexOf('begin_phase chart\n')).toBeGreaterThan(guard);
        expect(end).toBeGreaterThan(script.indexOf('begin_phase chart\n'));
        for (const kept of ['COLLECTOR_IMAGE="$(', 'COLLECTOR_REF="'])
            expect(script.indexOf(`\n${kept}`)).toBeLessThan(guard);
        expect(script.indexOf('begin_phase netpol')).toBeGreaterThan(end);
    });

    it('offers the supervisor control phase (issue #770)', async () => {
        const result = await runAsync('bash', ['scripts/test-k8s.sh', '--help'], { cwd: REPO_ROOT });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(
            '|recovery|services|takeover|control|acceptance|capacity|mcp|agent-action|replay|observability|credential-canary|drain|replicas|bench|claude-gateway|opencode-gateway]'
        );
    });

    it('delivers pinned org and workspace skills in the recovery phase and holds the sha set across a pod deletion', () => {
        const script = readLaneScript('scripts/test-k8s.sh');
        const stub = readRepoFile('scripts/k8s-stub.sh');
        expect(script).toContain('begin_phase recovery-skills');
        expect(script).toContain('scripts/lane-skills.mjs');
        expect(script).toContain('the resumed run holds the workspace skill at the sha it was made with');
        expect(script).toContain('the resumed run does not hold the version published after the task was made');
        expect(stub).toMatch(/\*factory-stub-skills\*\)[\s\S]*\.factory-skills\.json/);
    });

    it('runs the executors skill view builder on the resumed pod against a same-name checkout skill', () => {
        const script = readLaneScript('scripts/test-k8s.sh');
        const stub = readRepoFile('scripts/k8s-stub.sh');
        // The stub image carries the builder the entrypoints run, and the stub runs it in both modes.
        expect(script).toContain('docker/executor-common/skill-view.cjs');
        expect(script).toMatch(/COPY [^\\]*skill-view\.cjs[^\\]* \/usr\/local\/bin\//);
        expect(stub).toMatch(
            /\*factory-stub-skills\*\)[\s\S]*\/usr\/local\/bin\/skill-view\.cjs opencode[\s\S]*\/usr\/local\/bin\/skill-view\.cjs claude/
        );
        expect(stub).toContain('view $mode');
        expect(script).toContain('view opencode lane-ws-skill /task/.factory/skills-root/.claude/skills/lane-ws-skill');
        expect(script).toContain('the opencode view holds exactly one copy of the workspace skill');
    });

    it('runs the failure-matrix acceptance phase in the full cluster run, one named check per case (issue #779)', () => {
        const script = readLaneScript('scripts/test-k8s.sh');
        expect(script).toContain('if selected_phase acceptance; then');
        for (const c of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) expect(script).toContain(`'acceptance: ${c}. `);
        expect(script).toContain('--grace-period=0 --force');
        expect(script).toContain('the claim listing contains (a)');
    });
});

/*
 * scripts/kind-cluster.sh against stub `docker` and `kind` binaries. Each stub answers from the
 * environment and appends its argv to $STUB_LOG, so a case states the host it stands on and reads
 * back what the script did to it.
 */
const DOCKER_STUB = `#!/bin/sh
echo "docker $*" >>"$STUB_LOG"
case "$1" in
inspect)
    [ -n "$STUB_REGISTRY" ] || exit 1
    echo "$STUB_REGISTRY $STUB_NETWORK"
    ;;
port) [ -n "$STUB_PORT" ] || exit 1; echo "$STUB_PORT" ;;
ps) [ -z "$STUB_PS_FAIL" ] || exit 1; [ -z "$STUB_REGISTRY" ] || echo 0123abcd ;;
rm) [ -z "$STUB_RM_FAIL" ] || exit 1 ;;
exec)
    case "$*" in
    *"config dump"*) echo "    config_path = $STUB_CONFIG_PATH" ;;
    *"cat /etc/containerd/certs.d/localhost:5001/hosts.toml"*) [ -n "$STUB_HOSTS" ] || exit 1; echo "$STUB_HOSTS" ;;
    *) cat >>"$STUB_LOG" ;;
    esac
    ;;
esac
exit 0
`;
const KIND_STUB = `#!/bin/sh
echo "kind $*" >>"$STUB_LOG"
case "$*" in
"get clusters") [ -z "$STUB_CLUSTERS_FAIL" ] || exit 1; [ -z "$STUB_CLUSTERS" ] || printf '%s\\n' $STUB_CLUSTERS ;;
"get nodes --name "*) [ -z "$STUB_NODES_FAIL" ] || exit 1; [ -z "$STUB_NODES" ] || printf '%s\\n' $STUB_NODES ;;
esac
exit 0
`;
const MIRROR = '[host."http://kind-registry:5000"]';
const WIRED = {
    STUB_REGISTRY: 'true',
    STUB_NETWORK: 'kind',
    STUB_PORT: '127.0.0.1:5001',
    STUB_CONFIG_PATH: "'/etc/containerd/certs.d'",
    STUB_HOSTS: MIRROR,
    STUB_CLUSTERS: 'lane',
    STUB_NODES: 'lane-control-plane lane-worker',
};

const stubDirs: string[] = [];
// The stubs are read-only and identical for every case, so they are written once: the first exec of a freshly
// written script is the slow one on a loaded host. A case owns only its call log.
const stubBin = mkdtempSync(join(tmpdir(), 'kind-cluster-stubs-'));
writeFileSync(join(stubBin, 'docker'), DOCKER_STUB, { mode: 0o755 });
writeFileSync(join(stubBin, 'kind'), KIND_STUB, { mode: 0o755 });
// One teardown: kill and await live children first, then remove the dirs they run from (nested afterEach
// hooks run before this one, so the nested suites keep their dirs in stubDirs too).
afterEach(async () => {
    await killLiveChildren();
    for (const dir of stubDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterAll(() => rmSync(stubBin, { recursive: true, force: true }));

const run = promisify(execFile);

/** Runs the script asynchronously, so a loaded host stalls the case rather than the worker. */
const kindCluster = async (verb: string, host: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'kind-cluster-'));
    stubDirs.push(dir);
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');
    const env = { ...process.env, ...host, STUB_LOG: log, PATH: `${stubBin}:${process.env.PATH ?? ''}` };
    const result = await run('sh', ['scripts/kind-cluster.sh', verb, 'lane'], { cwd: REPO_ROOT, env }).then(
        ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({
            status: error.code ?? -1,
            stdout: error.stdout ?? '',
            stderr: error.stderr ?? '',
        })
    );
    return { ...result, calls: readFileSync(log, 'utf8') };
};

describe('kind cluster registry check', () => {
    it('refuses when the local registry is absent, naming make cluster for that cluster', async () => {
        const result = await kindCluster('check', { ...WIRED, STUB_REGISTRY: '' });
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('make cluster CLUSTER=lane');
        expect(result.stdout).not.toContain('make cleanup');
    });

    it.each([
        ['stopped', { STUB_REGISTRY: 'false' }],
        ['off the kind network', { STUB_NETWORK: '' }],
        ['published elsewhere', { STUB_PORT: '0.0.0.0:5001' }],
        ['published beyond loopback too', { STUB_PORT: '127.0.0.1:5001\n0.0.0.0:5001' }],
        ['with a hosts.toml pointing elsewhere', { STUB_HOSTS: '[host."http://elsewhere:5000"]' }],
        ['with no hosts.toml', { STUB_HOSTS: '' }],
        ['behind a failing node listing', { STUB_NODES_FAIL: '1' }],
    ])('refuses a registry or mirror %s, naming make cluster', async (_, broken) => {
        const result = await kindCluster('check', { ...WIRED, ...broken });
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('make cluster CLUSTER=lane');
        expect(result.stdout).not.toContain('make cleanup');
    });

    it('refuses a node created without the mirror config_path, naming make cleanup then make cluster', async () => {
        const result = await kindCluster('check', { ...WIRED, STUB_CONFIG_PATH: "''" });
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('make cleanup CLUSTER=lane');
        expect(result.stdout).toContain('make cluster CLUSTER=lane');
    });

    it('refuses a cluster that does not exist', async () => {
        const result = await kindCluster('check', { ...WIRED, STUB_NODES: '' });
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('make cluster CLUSTER=lane');
    });

    it('passes a cluster wired by make cluster, changing nothing', async () => {
        const result = await kindCluster('check', WIRED);
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.calls).not.toMatch(/docker (run|start|network connect|rm)|kind (create|delete)/);
    });
});

describe('kind cluster create and delete', () => {
    it('creates an absent cluster from the checked-in config and wires the registry into every node', async () => {
        const result = await kindCluster('create', {
            ...WIRED,
            STUB_CLUSTERS: '',
            STUB_REGISTRY: '',
            STUB_NETWORK: '',
        });
        expect(result.status).toBe(0);
        expect(result.calls).toMatch(/kind create cluster --name lane --config \S*scripts\/kind-cluster\.yaml/);
        expect(result.calls).toContain('docker run -d --restart=always -p 127.0.0.1:5001:5000 --name kind-registry');
        expect(result.calls).toContain('docker network connect kind kind-registry');
        for (const node of ['lane-control-plane', 'lane-worker']) {
            expect(result.calls).toContain(`docker exec -i ${node} sh -c`);
        }
        expect(result.calls.split(MIRROR)).toHaveLength(3);
    });

    it.each([
        ['fails', { STUB_NODES_FAIL: '1' }],
        ['comes back empty', { STUB_NODES: '' }],
    ])('refuses, wiring nothing, when the node listing %s', async (_, broken) => {
        const result = await kindCluster('create', { ...WIRED, ...broken });
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('make cluster CLUSTER=lane');
        expect(result.calls).not.toMatch(/docker (run|start|network connect)|docker exec -i/);
    });

    it('restarts a stopped registry instead of running a second one', async () => {
        const result = await kindCluster('create', { ...WIRED, STUB_REGISTRY: 'false' });
        expect(result.status).toBe(0);
        expect(result.calls).toContain('docker start kind-registry');
        expect(result.calls).not.toContain('docker run');
        expect(result.calls).not.toContain('kind create');
    });

    it('refuses an existing cluster created without the mirror config_path, touching nothing', async () => {
        const result = await kindCluster('create', { ...WIRED, STUB_CONFIG_PATH: "''" });
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('make cleanup CLUSTER=lane');
        expect(result.calls).not.toMatch(/docker (run|start|network connect)|docker exec -i/);
    });

    it('refuses a registry published anywhere but loopback 5001, naming how to replace it', async () => {
        const result = await kindCluster('create', { ...WIRED, STUB_PORT: '0.0.0.0:5001' });
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('docker rm -f kind-registry');
        expect(result.stdout).toContain('make cluster CLUSTER=lane');
        expect(result.calls).not.toContain('docker exec -i');
    });

    it('keeps the registry while another kind cluster still uses it', async () => {
        const result = await kindCluster('delete', { ...WIRED, STUB_CLUSTERS: 'other' });
        expect(result.status).toBe(0);
        expect(result.calls).toContain('kind delete cluster --name lane');
        expect(result.calls).not.toContain('docker rm');
    });

    it('fails when the registry it should remove cannot be removed', async () => {
        const result = await kindCluster('delete', { ...WIRED, STUB_CLUSTERS: '', STUB_RM_FAIL: '1' });
        expect(result.status).not.toBe(0);
        expect(result.calls).toContain('docker rm -f -v kind-registry');
    });

    it('fails, removing nothing, when it cannot tell whether the registry exists', async () => {
        const result = await kindCluster('delete', { ...WIRED, STUB_CLUSTERS: '', STUB_PS_FAIL: '1' });
        expect(result.status).not.toBe(0);
        expect(result.calls).not.toContain('docker rm');
    });

    it('has nothing to remove when the registry is already gone', async () => {
        const result = await kindCluster('delete', { ...WIRED, STUB_CLUSTERS: '', STUB_REGISTRY: '' });
        expect(result.status).toBe(0);
        expect(result.calls).not.toContain('docker rm');
    });

    it('keeps the registry when the cluster listing fails', async () => {
        const result = await kindCluster('delete', { ...WIRED, STUB_CLUSTERS: '', STUB_CLUSTERS_FAIL: '1' });
        expect(result.status).not.toBe(0);
        expect(result.calls).not.toContain('docker rm');
    });

    it('removes the registry and its volume with the last kind cluster', async () => {
        const result = await kindCluster('delete', { ...WIRED, STUB_CLUSTERS: '' });
        expect(result.status).toBe(0);
        expect(result.calls).toContain('docker rm -f -v kind-registry');
    });
});

describe('kind lane image load', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const load = script.slice(script.indexOf('begin_phase image-load'), script.indexOf('begin_phase deploy'));

    it('pushes the rebuilt images to the cluster registry under a per-run tag', () => {
        expect(script).toContain('LANE_REGISTRY=localhost:5001');
        expect(readRepoFile('scripts/kind-cluster.sh')).toContain('REGISTRY_HOST=localhost:5001');
        expect(script).toContain('DASH_REF="$DASH_REPO:$RELEASE"');
        expect(script).toContain('DRIVER_REF="$DRIVER_REPO:$RELEASE"');
        expect(script).toContain('STUB_REF="$LANE_REGISTRY/echo-executor:$RELEASE"');
        // One repository per role, never derived from an override: two overrides sharing a name
        // must not push over each other.
        expect(script).toContain('DASH_REPO="$LANE_REGISTRY/factory-ai"');
        expect(script).toContain('DRIVER_REPO="$LANE_REGISTRY/factory-driver"');
        for (const [image, ref] of [
            ['DASH_IMAGE', 'DASH_REF'],
            ['DRIVER_IMAGE', 'DRIVER_REF'],
            ['STUB_IMAGE', 'STUB_REF'],
        ]) {
            expect(load).toContain(`push_ref "$${image}" "$${ref}"`);
        }
        expect(load).toContain('docker push');
    });

    it('mirrors the pinned upstream images through the registry instead of side-loading them', () => {
        // kind load imports a whole copy into every node; the registry hands a node only what it lacks.
        expect(load).not.toContain('kind load');
        expect(script).toContain('COLLECTOR_REF="$LANE_REGISTRY/$COLLECTOR_IMAGE"');
        expect(script).toContain('POSTGRES_REF="$LANE_REGISTRY/$POSTGRES_IMAGE"');
        // Two thirds of the Debian image: a fresh node unpacks fewer bytes before the database starts.
        expect(script).toContain('POSTGRES_IMAGE=postgres:17-alpine');
        expect(load).toContain('push_ref "$COLLECTOR_IMAGE" "$COLLECTOR_REF"');
        expect(load).toContain('push_ref "$POSTGRES_IMAGE" "$POSTGRES_REF"');
        expect(script).toContain(`--set "collector.image.repository=$LANE_REGISTRY/$\{COLLECTOR_IMAGE%:*}"`);
        expect(script).toContain('--set "postgres.image=$POSTGRES_REF"');
        expect(script).toContain('--set "database.waitImage=$POSTGRES_REF"');
    });

    it('refuses a cluster without the registry before building anything', () => {
        const check = 'sh scripts/kind-cluster.sh check "$kind_name" || exit 1';
        expect(script).toContain(check);
        expect(script.indexOf(check)).toBeLessThan(script.indexOf('begin_phase images'));
    });

    it('deploys the pushed refs, never a bare side-loaded name', () => {
        expect(script).toContain('--set "dashboard.image.repository=$DASH_REPO"');
        expect(script).toContain('--set-string "dashboard.image.tag=$RELEASE"');
        expect(script).toContain('--set "driver.image.repository=$DRIVER_REPO"');
        expect(script).toContain('--set-string "driver.image.tag=$RELEASE"');
    });
});

describe('kind lane pod timeline', () => {
    const SINCE = '2026-01-01T00:00:00Z';
    const event = (name: string, reason: string, at: string, message = '') => ({
        involvedObject: { kind: 'Pod', name },
        reason,
        message,
        firstTimestamp: at,
    });
    const timeline = async (items: unknown[], pattern = '^(rel-|factory-runner-)') => {
        const child = execFile('node', ['scripts/k8s-pod-timeline.mjs', SINCE, pattern], { cwd: REPO_ROOT });
        child.stdin?.end(JSON.stringify({ items }));
        let stdout = '';
        child.stdout?.on('data', (d: Buffer) => {
            stdout += d.toString();
        });
        const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
        expect(code).toBe(0);
        return stdout
            .replace(/\n$/, '')
            .split('\n')
            .map((line) => line.split('\t'));
    };

    it("reads kubelet's own pull time, and an image already on the node as present", async () => {
        const rows = await timeline([
            event('rel-factory-abc', 'Scheduled', '2026-01-01T00:00:10Z'),
            event(
                'rel-factory-abc',
                'Pulled',
                '2026-01-01T00:01:20Z',
                'Successfully pulled image "localhost:5001/factory-ai:rel" in 1m2.5s (1m2.5s including waiting). Image size: 1 bytes.'
            ),
            event('rel-factory-abc', 'Started', '2026-01-01T00:01:22Z'),
            event(
                'factory-runner-1',
                'Pulled',
                '2026-01-01T00:02:00Z',
                'Container image "localhost:5001/echo-executor:rel" already present on machine'
            ),
            event('factory-runner-1', 'Scheduled', '2026-01-01T00:01:59Z'),
        ]);
        expect(rows).toEqual([
            ['pod', 'image', 'scheduled', 'pulled_at', 'pull_seconds', 'started'],
            ['rel-factory-abc', 'localhost:5001/factory-ai:rel', '10', '80', '62.5', '82'],
            ['factory-runner-1', 'localhost:5001/echo-executor:rel', '119', '120', 'present', ''],
        ]);
    });

    it('keeps only pods the run started: matching names, at or after the start', async () => {
        const rows = await timeline([
            event('rel-early', 'Scheduled', '2025-12-31T23:59:59Z'),
            event('dev-factory-xyz', 'Scheduled', '2026-01-01T00:00:05Z'),
            {
                ...event('rel-job', 'Scheduled', '2026-01-01T00:00:05Z'),
                involvedObject: { kind: 'Job', name: 'rel-job' },
            },
            { ...event('rel-new', 'Scheduled', ''), firstTimestamp: null, eventTime: '2026-01-01T00:00:07.500000Z' },
        ]);
        expect(rows.map((row) => row[0])).toEqual(['pod', 'rel-new']);
        expect(rows[1]?.[2]).toBe('8');
    });
});

describe('kind lane timing evidence', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const cleanup = script.slice(script.indexOf('cleanup() {'), script.indexOf('trap cleanup EXIT'));

    it('records every check with the seconds since the one before it', () => {
        // Regexes, not literals: the shell expansion reads as a template placeholder to noTemplateCurlyInString.
        expect(script).toMatch(/CHECKS_FILE="\$\{TIMINGS_FILE%\.tsv}\.checks\.tsv"/);
        const lib = readRepoFile('scripts/lane-lib.sh');
        for (const helper of ['ok() {', 'bad() {']) {
            const body = lib.slice(lib.indexOf(helper), lib.indexOf('\n}\n', lib.indexOf(helper)));
            expect(body).toContain('check_timing');
        }
    });

    it('writes the pod timeline from events before cleanup uninstalls anything', () => {
        expect(script).toMatch(/PODS_FILE="\$\{TIMINGS_FILE%\.tsv}\.pods\.tsv"/);
        const dump = cleanup.indexOf('node scripts/k8s-pod-timeline.mjs "$deploy_started_at"');
        // Not every factory- pod: the release name itself starts factory-, and so would a neighbour's.
        expect(cleanup).toContain('"^($RELEASE-|factory-(runner|reclaim|gate|orphan)-)"');
        expect(cleanup).toContain('kubectl get events -n "$NAMESPACE" -o json --request-timeout=20s');
        expect(dump).toBeGreaterThan(-1);
        expect(dump).toBeLessThan(cleanup.indexOf('helm uninstall'));
        expect(script.indexOf('deploy_started_at="$(date -u')).toBeGreaterThan(script.indexOf('begin_phase deploy'));
    });

    it('keeps the smoke driver log before recovery replaces the driver', () => {
        expect(script).toMatch(/--all-containers --timestamps --prefix --tail=-1/);
        const driver = script.indexOf(
            'save_logs "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component=driver" "$DRIVER_LOG"'
        );
        expect(driver).toBeGreaterThan(script.indexOf("ok 'the reaper removes the orphan Service'"));
        expect(driver).toBeLessThan(script.indexOf('begin_phase admission'));
    });

    it('streams the first smoke runner while it runs, since the driver reaps it once finished', () => {
        const stream = script.indexOf(
            'kubectl logs -f "$smoke_pod" -n "$NAMESPACE" --all-containers --timestamps --prefix >"$RUNNER_LOG"'
        );
        expect(stream).toBeGreaterThan(script.indexOf('smoke_pod="$(await_runner_pod "$id")"'));
        expect(stream).toBeLessThan(script.indexOf('release_stub "$smoke_release"'));
        // Stopped at the end of smoke and, on any early exit, by cleanup.
        expect(script.slice(script.indexOf('save_logs "app.kubernetes.io/instance'))).toMatch(
            /kill "\$runner_log_pid"/
        );
        expect(cleanup).toMatch(/kill "\$runner_log_pid"/);
    });
});

describe('kind lane replicas phase', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const replicas = readLaneScript('scripts/lanes/k8s/replicas.sh');
    const cleanup = script.slice(script.indexOf('cleanup() {'), script.indexOf('trap cleanup EXIT'));

    it('runs only when asked for, installs two replicas on its own object store and cordons no node', () => {
        expect(replicas).toContain('if [ "$PHASE" = replicas ]; then');
        expect(script).not.toMatch(/selected_phase replicas/);
        expect(script).toContain('--set dashboard.replicas=2');
        expect(script).toContain('artifacts.credentialsExistingSecret=$RELEASE-s3');
        expect(script).toMatch(
            /if \[ "\$PHASE" = replicas \]; then\n\s+# The two boards must find two nodes, so no worker is cordoned/
        );
        expect(script).toContain('the replicas phase needs two Ready, schedulable nodes');
    });

    it('removes the object store on every exit, installed or not', () => {
        expect(cleanup).toMatch(/s3_created[\s\S]*kubectl delete pod,service,secret "\$RELEASE-s3"/);
    });

    it('checks the ledger against the shipped files and the survivor, the driver and every task after a board is deleted', () => {
        expect(replicas).toContain('schema_migrations');
        expect(replicas).toContain('start_port_forward "pod/$survivor"');
        expect(replicas).toContain('await_brief "$id" \'succeeded*\' 300');
        expect(replicas).toContain('the driver kept its pod and never restarted');
    });
});

describe('kind lane takeover and drain phases (issue #829)', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const cleanup = script.slice(script.indexOf('cleanup() {'), script.indexOf('trap cleanup EXIT'));
    const takeover = script.slice(
        script.indexOf('if selected_phase takeover; then'),
        script.indexOf('if selected_phase control; then')
    );
    const drain = script.slice(script.indexOf('if [ "$PHASE" = drain ]; then'));

    it('runs takeover in all, between services and control, and drain only when asked for', () => {
        expect(script.indexOf('if selected_phase takeover; then')).toBeGreaterThan(
            script.indexOf('if selected_phase services; then')
        );
        expect(script.indexOf('if selected_phase takeover; then')).toBeLessThan(
            script.indexOf('if selected_phase control; then')
        );
        expect(script).not.toMatch(/selected_phase drain/);
        expect(script).toMatch(
            /all\|smoke\|admission\|workspace\|recovery\|services\|takeover\|control\|acceptance\|capacity\|mcp\|agent-action\|replay\|observability\|credential-canary\|drain\|replicas\|bench\|claude-gateway\|opencode-gateway\)/
        );
    });

    // the chart's MCP server is exercised in the cluster, and the board is put back for the phases after it.
    it('runs the mcp phase after capacity: one client pass through the port-forward, then MCP off again', () => {
        expect(script.indexOf('if selected_phase mcp; then')).toBeGreaterThan(
            script.indexOf('if selected_phase capacity; then')
        );
        const phase = script.slice(
            script.indexOf('if selected_phase mcp; then'),
            script.indexOf('if [ "$PHASE" = bench ]')
        );
        expect(phase).toContain('scripts/mcp-kind-client.mjs');
        expect(phase).toContain('MCP_ENABLED=true');
        expect(phase).toContain('MCP_ENABLED=false');
    });

    it('kills the driver pod at setup, agent, gates and publish, counting from outside the pods', () => {
        expect(script).toContain('.lane-kill');
        for (const step of ['t1', 't2', 't4', 't5']) {
            expect(takeover).toContain(`-${step}"`);
        }
        expect(script).toContain('kubectl delete pod -l "$DRIVER_SEL" -n "$NAMESPACE" --grace-period=0 --force');
        expect(takeover).toContain('tk_kill');
        expect(script).toContain('expired="$(expire_claim_one "$1")"');
        expect(takeover).toContain('factory-stub-commit');
        expect(takeover).toContain('lane-gh-hold');
        // Barriers sit on the job's own task volume, reached through its pods, never the dashboard's claim.
        expect(script).toContain('TK_D="/task/.lane-kill-"');
        expect(takeover).toContain('tk_use "$t5"');
        expect(script).not.toContain('/workspaces/$member_path');
        expect(takeover).toContain('supervisor: rebound to claim 2');
        expect(takeover).toContain("resumed gates from claim 1's checkpoint");
        // A group whose agent exited while its supervisor serves is taken over, never waited out.
        for (const step of ['t4', 't5']) {
            expect(takeover).toContain(`"$(driver_logs)" "job $${step}: $TOOK_OVER"`);
            expect(takeover).toContain(`expect_not_contains '${step}: the finished runner was not waited out'`);
        }
        expect(takeover).toContain("commit_plan takeover-restore ''");
    });

    it('reads nothing unconfirmed as empty, and leaves nothing of a settled job', () => {
        expect(script).toMatch(/tk_count\(\) \{[^}]*printf '\?'/);
        expect(script).toMatch(
            /kubectl get jobs,pods -l "factory\.job=\$1,app\.kubernetes\.io\/instance=\$RELEASE"[^\n]*--request-timeout=10s/
        );
    });

    it('drains the driver node and the runner node, times them, and uncordons', () => {
        expect(drain).toContain('kubectl drain');
        expect(drain).toContain('--ignore-daemonsets');
        expect(drain).toContain('.recovery.tsv');
        expect(drain).toContain('uncordon');
        expect(drain).toContain('make cleanup CLUSTER=');
        expect(cleanup).toContain('uncordon');
    });

    it('keeps the shared node label as the drain-layout marker and provisions no shared volume', () => {
        expect(script).toContain('factory.lane/shared');
        for (const gone of ['factory-lane-shared', 'shared_pv', 'SHARED_SETS']) {
            expect(script).not.toContain(gone);
        }
        expect(script).not.toMatch(/kubectl delete pv\b(?!c)/);
    });
});

describe('kind lane compressed timers and stall evidence (issue #829)', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const install = script.slice(script.indexOf(`helm install "$RELEASE" charts/factory "$\{LOCAL_SETS[@]}"`));
    const installCall = install.slice(0, install.indexOf('>/dev/null'));

    it('installs the driver with a short lease, a short handover and a short rebind grace', () => {
        expect(script).toContain('LANE_LEASE_S=15');
        expect(installCall).toContain('--set-string driver.leaseSeconds="$LANE_LEASE_S"');
        // The chart hands over at once by default; the lane's hard-kill case needs a 10 s window.
        expect(installCall).toContain('--set-string driver.handoverMs=10000');
        expect(installCall).toContain('driver.terminationGracePeriodSeconds=70');
        // A rebind reaches the supervisor through the kubelet's Secret refresh (64 s measured on the kind
        // nodes, docs/kubernetes.md): the grace must outlast it, or the group ends before it can follow.
        expect(script).toContain(`LANE_REBIND_GRACE_S=$((2 * $\{KUBELET_SYNC_S:-60} + 10))`);
        expect(installCall).toContain('--set-string driver.rebindGraceMs="$((LANE_REBIND_GRACE_S * 1000))"');
    });

    // #950: the 15 s lease needs an orphan bound of 10 s (L >= orphan + L/3), under the 30 s production floor
    // and over a long poll the floor outlasts by 5 s. All three derive from the lease, and the driver refuses a mismatch.
    it('derives the orphan floor and the step long poll from the lease, and installs both', () => {
        expect(script).toContain('LANE_ORPHAN_S=$((LANE_LEASE_S - LANE_LEASE_S / 3))');
        expect(script).toContain('LANE_STEP_WAIT_MS=$((LANE_ORPHAN_S * 200))');
        expect(installCall).toContain('--set-string driver.orphanMinMs="$((LANE_ORPHAN_S * 1000))"');
        expect(installCall).toContain('--set-string driver.stepWaitMs="$LANE_STEP_WAIT_MS"');
        expect(script).not.toContain('LANE_ORPHAN_S=30');
    });

    it('renders DRIVER_ORPHAN_MIN_MS and DRIVER_STEP_WAIT_MS from chart values whose defaults are the production ones', () => {
        const values = readRepoFile('charts/factory/values.yaml');
        const template = readRepoFile('charts/factory/templates/driver-deployment.yaml');
        expect(template).toContain('- name: DRIVER_ORPHAN_MIN_MS');
        expect(template).toContain('value: {{ $.Values.driver.orphanMinMs | quote }}');
        expect(template).toContain('- name: DRIVER_STEP_WAIT_MS');
        expect(template).toContain('value: {{ $.Values.driver.stepWaitMs | quote }}');
        expect(values).toContain(`    orphanMinMs: '${SUPERVISOR_ORPHAN_MIN_MS}'`);
        expect(values).toContain(`    stepWaitMs: '${SUPERVISOR_STEP_WAIT_MS}'`);
        expect(script).toContain(`'value: "${SUPERVISOR_ORPHAN_MIN_MS}"'`);
        expect(script).toContain(`'value: "${SUPERVISOR_STEP_WAIT_MS}"'`);
    });

    it('waits out a handed-over runner for the takeover bound (lease plus rebind grace), and expects the takeover', () => {
        expect(script).toContain('HANDOVER_S=$((LANE_LEASE_S + LANE_REBIND_GRACE_S + LANE_MARGIN_S))');
        expect(script).toContain('ORPHANED_S=$((LANE_ORPHAN_S + HANDOVER_S))');
        expect(script).toContain('await_job_complete "$hard_job" "$ORPHANED_S"');
        expect(script).toContain('await_job_complete "$drained_job" "$HANDOVER_S"');
        expect(script).toContain('"job $hard: $TOOK_OVER"');
        // The hard kill's Job may be deleted by the adopter before Complete is seen: gone plus a succeeded row is the end.
        expect(script).toContain('case "$(await_brief "$hard" \'succeeded*\' 60)" in succeeded*)');
        expect(script).toContain('"job $drained: $ADOPTED"');
    });

    it('renders DRIVER_REBIND_GRACE_MS from a chart value whose default is the driver default', () => {
        const values = readRepoFile('charts/factory/values.yaml');
        const template = readRepoFile('charts/factory/templates/driver-deployment.yaml');
        expect(template).toContain('- name: DRIVER_REBIND_GRACE_MS');
        expect(template).toContain('value: {{ $.Values.driver.rebindGraceMs | quote }}');
        expect(values).toContain(`    rebindGraceMs: '${SUPERVISOR_REBIND_GRACE_MS}'`);
        expect(script).toContain(`'value: "${SUPERVISOR_REBIND_GRACE_MS}"'`);
    });

    it('dumps a job that never settled: pods and Jobs, a describe and every container log, each bounded', () => {
        const dump = script.slice(script.indexOf('kind_dump_stall() {'), script.indexOf('\nawait_brief() {'));
        expect(dump).toContain('sel="factory.job=$1,app.kubernetes.io/instance=$RELEASE"');
        expect(dump).toContain('kubectl get pods,jobs -l "$sel"');
        expect(dump).toContain('-o wide');
        expect(dump).toContain('kubectl describe pods');
        expect(dump).toContain('kubectl logs --all-containers --tail=40 -l "$sel"');
        for (const call of dump.split('\n').filter((l) => /^\s+kubectl /.test(l))) {
            expect(call).toContain('--request-timeout=10s');
        }
        expect(dump).toContain(`$\{TIMINGS_FILE%.tsv}.stall-$1.log`);
        const brief = script.slice(script.indexOf('\nawait_brief() {'), script.indexOf('\nDRIVER_DEPLOY='));
        expect(brief).toMatch(/done\n {4}kind_dump_stall "\$1"\n/);
    });
});

describe('kind lane gateway-era assertions', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const capacity = readLaneScript('scripts/lanes/k8s/capacity.sh');
    const smoke = script.slice(
        script.indexOf('# --- A selected provider connection'),
        script.indexOf('# --- The agent')
    );

    it('expects no model credential in the connection task pod and the connection key at the scripted model', () => {
        expect(smoke).not.toContain('"model-env key=$CONNECTION_KEY"');
        expect(smoke).not.toContain("'base= bearer='");
        expect(smoke).toContain("'model-env key=unset '");
        expect(smoke).toContain('factory-stub-gateway-call');
        expect(smoke).toContain('authSeen');
    });

    it('mints the probe attempt token with the board helper and gives the attempt a member as owner', () => {
        expect(script).toContain('mintGatewayToken');
        expect(script).toContain('./server/dist/db/gateway-token.js');
        expect(script).not.toContain('createHmac');
        expect(script).toContain('execution_user_id');
        expect(script).toContain('org_membership');
    });

    it('probes token validity on a path under no registered route, so route resolution cannot change the answer', () => {
        const probe = script.slice(
            script.indexOf("GATEWAY_PROBE_JS='"),
            script.indexOf('if selected_phase smoke; then\n    gw_org')
        );
        expect(probe).toContain('/lane-no-route/x');
        expect(probe).not.toContain('/anthropic/');
    });

    it('waits for a confirmed owner of the first heavy task instead of one snapshot', () => {
        expect(capacity).toContain('cap_owner_wait()');
        expect(capacity).toMatch(/h1_owner="\$\(cap_owner_wait "\$h1"\)"/);
        expect(capacity).not.toContain('h1_owner="$(cap_owner_of');
    });

    it('gives each lane member an organization with an installation of its own, which the git route needs', () => {
        const body = script.match(/^mint_member\(\) \{[\s\S]*?^\}/m)?.[0] ?? '';
        const insert = body.match(/insert into organization \(([^)]*)\)\s*values \(([^;]*?)\) returning id/)?.[0] ?? '';
        expect(insert).toContain('installation_id');
        expect(insert).toContain(":'login'");
    });

    it('expects the connection key at the scripted model of an OpenCode task, and no interruption of a retried call', () => {
        const opencode = readLaneScript('scripts/lanes/k8s/opencode-gateway.sh');
        expect(opencode).toContain(`OGW_SEEN='["fake-key"]'`);
        expect(opencode).not.toMatch(/OGW_SEEN="\[\\"\$OGW_KEY/);
        // The brief of an attempt with no interruption has no claim sequence and no reason: `status|attempts|0||`.
        expect(opencode).toContain(`'succeeded|1|0||') ok 'opencode-gateway: a gateway lost mid-stream`);
        expect(opencode).not.toContain(`'succeeded|1|0|1|'`);
    });
});

describe('kind lane capacity phase (issue #831)', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const cleanup = script.slice(script.indexOf('cleanup() {'), script.indexOf('trap cleanup EXIT'));
    const capacity = script.slice(
        script.indexOf('if selected_phase capacity; then'),
        script.indexOf('if [ "$PHASE" = bench ]; then')
    );

    it('runs in all, after control, and is not the drain phase', () => {
        expect(script.indexOf('if selected_phase capacity; then')).toBeGreaterThan(
            script.indexOf('if selected_phase control; then')
        );
        expect(script).not.toMatch(/selected_phase drain/);
    });

    it('runs two driver replicas under one shared budget, kills one and samples the rows', () => {
        expect(capacity).toContain('ADMISSION_MAX_RUNNING=2');
        expect(capacity).toContain('--replicas=2');
        expect(capacity).toContain('kill_driver_pods');
        expect(capacity).toContain('expire_claim_one');
        expect(capacity).toContain('claimed_by');
        expect(capacity).toContain('admission_slot_global');
        expect(capacity).toContain('.capacity.tsv');
        expect(capacity).toContain('--request-timeout');
        expect(capacity).toContain('job $h1: $TOOK_OVER');
    });

    it('restores the budget, the board connection and the driver replica count on every path', () => {
        expect(capacity).toContain('ADMISSION_MAX_RUNNING=');
        expect(capacity).toMatch(/ADMISSION_MAX_RUNNING= /);
        expect(capacity).toContain('--replicas=1');
        expect(capacity).toContain('start_port_forward');
        expect(cleanup).toMatch(/kill "\$capacity_sampler_pid"/);
    });
});

describe('kind lane services restart case (issue #926)', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const fnStart = script.indexOf('\nend_postgres_sidecar() {');
    const fn = script.slice(fnStart, script.indexOf('\n}\n', fnStart) + 3);

    // A faked `kubectl` on PATH: pg_isready fails STUB_NOT_READY times, then succeeds; every call is logged.
    const KUBECTL_STUB = `#!/bin/sh
echo "$*" >>"$STUB_LOG"
case "$*" in
*pg_isready*)
    n=$(cat "$STUB_COUNT" 2>/dev/null || echo 0)
    echo $((n + 1)) >"$STUB_COUNT"
    [ "$n" -ge "$STUB_NOT_READY" ] || exit 1
    ;;
esac
`;
    const endSidecar = async (notReady: number, env: Record<string, string> = {}) => {
        const dir = mkdtempSync(join(tmpdir(), 'k8s-lane-pg-'));
        stubDirs.push(dir);
        writeFileSync(join(dir, 'kubectl'), KUBECTL_STUB);
        chmodSync(join(dir, 'kubectl'), 0o755);
        const harness = `NAMESPACE=ns\nbad() { echo "BAD $1"; }\n${fn}\nend_postgres_sidecar pod-x; echo "rc=$?"\n`;
        const result = await runAsync('bash', ['-c', harness], {
            env: {
                ...process.env,
                PATH: `${dir}:${process.env.PATH ?? ''}`,
                STUB_LOG: join(dir, 'log'),
                STUB_COUNT: join(dir, 'count'),
                STUB_NOT_READY: String(notReady),
                ...env,
            },
        });
        const calls = readFileSync(join(dir, 'log'), 'utf8').trim().split('\n');
        return { out: result.stdout, calls };
    };

    it('extracts the wait from the lane script', () => {
        expect(fnStart).toBeGreaterThan(-1);
        expect(fn).toContain('pg_isready -q -h 127.0.0.1');
    });

    // `kill 1` is dropped by the postgres image while its entrypoint (pid 1, no SIGTERM handler) still
    // initialises the data directory, so a kill sent before the server is ready restarts nothing.
    it('ends the postgres sidecar only after pg_isready has succeeded', async () => {
        const { out, calls } = await endSidecar(2);
        expect(out).toContain('rc=0');
        const kills = calls.flatMap((c, i) => (c.includes('kill 1') ? [i] : []));
        expect(kills).toEqual([3]);
        expect(calls.slice(0, 3).every((c) => c.includes('pg_isready'))).toBe(true);
    });

    it('fails the case and never ends the sidecar when postgres is not ready by the deadline', async () => {
        const { out, calls } = await endSidecar(1000, { PG_READY_SECONDS: '2' });
        expect(out).toContain('BAD the postgres sidecar accepts connections before it is ended');
        expect(out).toContain('rc=1');
        expect(calls.some((c) => c.includes('kill 1'))).toBe(false);
    });

    it('bounds the wait well inside the stub agent lifetime and the request timeout', () => {
        const stub = readRepoFile('scripts/k8s-stub.sh');
        const lifetime = Number(/FACTORY_STUB_TIMEOUT_SECONDS:-(\d+)/.exec(stub)?.[1]);
        const deadline = Number(/PG_READY_SECONDS:-(\d+)/.exec(fn)?.[1]);
        const request = Number(/--request-timeout=(\d+)s/.exec(fn)?.[1]);
        expect(deadline + request + 1).toBeLessThanOrEqual(lifetime / 2);
    });
});

describe('kind lane bench phase (issue #831)', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const cleanup = script.slice(script.indexOf('cleanup() {'), script.indexOf('trap cleanup EXIT'));
    const bench = script.slice(
        script.indexOf('if [ "$PHASE" = bench ]; then'),
        script.lastIndexOf("printf '\\n%d passed")
    );

    it('runs only when asked for, after capacity, and never through selected_phase', () => {
        expect(bench.length).toBeGreaterThan(0);
        expect(script.indexOf('if [ "$PHASE" = bench ]; then')).toBeGreaterThan(
            script.indexOf('if selected_phase capacity; then')
        );
        expect(script).not.toMatch(/selected_phase bench/);
    });

    it('offers the phase in --help and says it is left out of all', async () => {
        const result = await runAsync('bash', ['scripts/test-k8s.sh', '--help'], { cwd: REPO_ROOT });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('|drain|replicas|bench|claude-gateway|opencode-gateway]');
        expect(result.stdout).toMatch(/leaves out drain and replicas .* and bench/);
    });

    it('measures the cells the issue asks for at the chart production pace', () => {
        expect(bench).toContain('for bench_n in 1 4 8 16');
        expect(bench).toContain('for bench_r in 1 2');
        expect(bench).toContain('for bench_n in 1 8; do bench_cell recovery');
        expect(bench).toContain('helm upgrade "$RELEASE" charts/factory --reuse-values');
        expect(bench).toContain('driver.replicas=$1');
        for (const key of ['pollMs', 'leaseSeconds', 'reapIntervalMs', 'reapGraceMs']) {
            expect(bench).toContain(`bench_default ${key}`);
        }
        expect(bench).toContain('factory-stub-sleep-$task_s');
        expect(bench).toContain('.bench.tsv');
        expect(bench).toContain('scripts/bench-summary.mjs');
    });

    it('has no scrape: no bearer, no metrics token, no exec into a pod for series', () => {
        expect(bench).not.toContain('bench_scrape');
        expect(bench).not.toContain('METRICS_TOKEN');
        expect(bench).not.toContain('JOB_BOARD_TOKEN');
    });

    it('bounds every cluster call and every wait, and reads a failed read as another poll', () => {
        const calls = bench
            .split('\n')
            .filter((l) => /\bkubectl (exec|get|rollout)\b/.test(l) && !l.trim().startsWith('#'));
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) expect(call, call).toMatch(/bounded |\| node|--request-timeout/);
        expect(bench).toContain('--request-timeout');
        for (const wait of bench.split('\n').filter((l) => /^\s*while \[/.test(l))) {
            expect(wait, wait).toMatch(/date \+%s/);
        }
    });

    it('stops the sampler at the cell and in cleanup, and never reads a failed sample as a count', () => {
        expect(cleanup).toMatch(/kill "\$bench_sampler_pid"/);
        expect(bench).toContain('bench_stop_sampler');
        expect(bench).toContain("row='?'");
        expect(bench).toContain('bench_sample "$BENCH_DIR/$cell.sampler.tsv" "$deadline"');
    });

    it('fails a recovery cell on a task that does not succeed, and reads the kill from the claim rows', () => {
        expect(bench).toContain("status = 'succeeded'");
        expect(bench).toContain('kill_driver_pods');
        expect(bench).toContain('j.claim_seq > v.seq');
        expect(bench).toContain('held_s');
        expect(bench).toContain('settled_s');
    });

    // Codex round 1 on S6: evidence from an earlier run or an unconfirmed kill is never evidence.
    it('starts from a fresh directory, so no evidence of an earlier run survives', () => {
        expect(bench).toContain('rm -rf -- "${BENCH_DIR:?}" "${BENCH_TSV:?}"');
        expect(bench.indexOf('rm -rf -- "${BENCH_DIR:?}"')).toBeLessThan(bench.indexOf('mkdir -p "$BENCH_DIR"'));
    });

    it('records each pod answer time and no shared window', () => {
        expect(bench).not.toMatch(/bench_meta "\$cell" [ab]_at/);
    });

    it('ends a recovery cell whose driver kill is not confirmed', () => {
        expect(bench).toContain('bench_meta "$cell" kill_confirmed yes');
        const refused = bench.slice(bench.indexOf('bench_meta "$cell" kill_confirmed no'));
        expect(refused.slice(0, 600)).toContain('return 1');
        expect(bench).toMatch(/kill_driver_pods; \}/);
    });

    it('moves the pod timeline into place only when it was read', () => {
        expect(bench).toContain('mv "$BENCH_DIR/$cell.pods.tsv.tmp" "$BENCH_DIR/$cell.pods.tsv"');
    });

    it('times a recovery cell from the last finish in the database, not from the end of a wait', () => {
        expect(bench).toContain('select floor(extract(epoch from max(finished_at))) from job');
        expect(bench).not.toContain('settled_s "$(($(date +%s) - a_at))"');
        expect(bench).toContain('settled_s "$((last - a_at))"');
    });
});

describe('kind lane observability phase', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const raw = readRepoFile('scripts/test-k8s.sh');
    const phaseStart = script.indexOf('if selected_phase observability; then');
    const phase = script.slice(phaseStart, script.indexOf('if [ "$PHASE" = bench ]; then'));
    const netpol = script.slice(
        script.indexOf('if [ "$MODE" = \'--netpol\' ]; then'),
        script.indexOf('# --- Phase two')
    );

    it('is a valid --phase, sourced between mcp and bench', async () => {
        const result = await runAsync('bash', ['scripts/test-k8s.sh', '--help'], { cwd: REPO_ROOT });
        expect(result.stdout).toContain(
            '|mcp|agent-action|replay|observability|credential-canary|drain|replicas|bench|claude-gateway|opencode-gateway]'
        );
        expect(raw).toMatch(/all\|[a-z|-]*\|observability\|[a-z|-]*\)/);
        const mcp = raw.indexOf('. "$REPO/scripts/lanes/k8s/mcp.sh"');
        const observability = raw.indexOf('. "$REPO/scripts/lanes/k8s/observability.sh"');
        const bench = raw.indexOf('. "$REPO/scripts/lanes/k8s/bench.sh"');
        const agentAction = raw.indexOf('. "$REPO/scripts/lanes/k8s/agent-action.sh"');
        const replay = raw.indexOf('. "$REPO/scripts/lanes/k8s/replay.sh"');
        expect(mcp).toBeGreaterThan(-1);
        // agent-action follows the mcp block directly; observability still comes after both and before bench.
        expect(agentAction).toBeGreaterThan(mcp);
        expect(replay).toBeGreaterThan(agentAction);
        expect(observability).toBeGreaterThan(replay);
        expect(bench).toBeGreaterThan(observability);
    });

    it('reads the trace file through the verdict script and bounds every kubectl and helm call', () => {
        expect(phaseStart).toBeGreaterThan(-1);
        expect(phase).toContain('scripts/k8s-ops-spans.mjs');
        const calls = phase
            .split('\n')
            .filter((line) => !/^\s*(#|bad |ok )/.test(line))
            .filter((line) => /\b(kubectl|helm) (exec|scale|upgrade|get|rollout|create|delete|port-forward)/.test(line))
            .filter((line) => !line.includes('port-forward') || !line.includes('start_port_forward'));
        expect(calls.length).toBeGreaterThan(0);
        for (const line of calls) expect(line, line).toMatch(/bounded|\$\(\(|--request-timeout/);
    });

    it('scales the ops collector to zero before a second task must succeed', () => {
        const scale = phase.indexOf('--replicas=0');
        expect(scale).toBeGreaterThan(-1);
        // The helper settles a task on `succeeded*`; each call after the scale is a task that must still run.
        expect(phase).toMatch(/obs_run_task\(\)[^\n]*\n(?:[^\n]*\n)*?[^\n]*await_brief "\$id" 'succeeded\*'/);
        const awaits = [...phase.matchAll(/^\s*obs_run_task '/gm)].map((match) => match.index ?? 0);
        expect(awaits.length).toBeGreaterThanOrEqual(2);
        expect(awaits.some((at) => at > scale)).toBe(true);
    });

    it('restores observability off on every path: the last helm upgrade, with no exit after it', () => {
        const last = phase.lastIndexOf('helm upgrade');
        expect(phase.slice(last)).toContain('observability.enabled=false');
        expect(phase.slice(last)).not.toMatch(/\bexit\b/);
        expect(phase.slice(0, last)).not.toMatch(/^\s*exit\b/m);
    });

    // The board this phase rolls keeps no object written before the roll, so a skill pinned by an earlier
    // phase is unavailable to the lane member. The phase queues as a member of its own.
    const runObsTask = async (obsToken: string) => {
        const fn = phase.match(/^obs_run_task\(\) \{[\s\S]*?^\}/m)?.[0] ?? '';
        const dir = mkdtempSync(join(tmpdir(), 'k8s-lane-obs-'));
        stubDirs.push(dir);
        const log = join(dir, 'calls.log');
        const harness = [
            'ok() { :; }',
            `bad() { echo "bad $1" >>"${log}"; }`,
            `queue_job() { echo "queue $FACTORY_TOKEN" >>"${log}"; printf job-1; }`,
            `await_brief() { echo "await $FACTORY_TOKEN" >>"${log}"; printf 'succeeded|1|0||'; }`,
            fn,
            `obs_token='${obsToken}'`,
            'obs_run_task t cmd',
        ].join('\n');
        const result = await runAsync('bash', ['-c', harness], {
            cwd: REPO_ROOT,
            env: { ...process.env, FACTORY_TOKEN: 'lane-token' },
        });
        let calls = '';
        try {
            calls = readFileSync(log, 'utf8');
        } catch {}
        return { status: result.status, calls };
    };

    it('queues and awaits its tasks as a member of its own, never the lane member', async () => {
        const { status, calls } = await runObsTask('obs-token');
        expect(status).toBe(0);
        expect(calls).toBe('queue obs-token\nawait obs-token\n');
    });

    it('refuses to queue when it has no member of its own', async () => {
        const { status, calls } = await runObsTask('');
        expect(status).not.toBe(0);
        expect(calls).not.toMatch(/^queue /m);
        expect(calls.split('\n').filter((line) => line.startsWith('bad '))).toHaveLength(1);
    });

    it('mints its member and stores its executor before the first task, and never names the lane member', () => {
        const mint = phase.indexOf('mint_member "obs-');
        const store = phase.indexOf('FACTORY_TOKEN="$obs_token" store_executor');
        const first = phase.indexOf("obs_run_task '");
        expect(mint).toBeGreaterThan(-1);
        expect(store).toBeGreaterThan(mint);
        expect(first).toBeGreaterThan(store);
        expect(phase).not.toMatch(/\$member\b/);
    });

    it('mints a lane member through one bounded psql call shared with capacity', () => {
        const body = script.match(/^mint_member\(\) \{[\s\S]*?^\}/m)?.[0] ?? '';
        const exec = body.split('\n').find((line) => line.includes('kubectl exec')) ?? '';
        expect(exec).toContain('bounded');
        expect(exec).toContain('--request-timeout');
        expect(script).not.toContain('cap_mint()');
        expect(script).not.toContain('cap_executors()');
        const capacity = script.slice(
            script.indexOf('if selected_phase capacity; then'),
            script.indexOf('if selected_phase mcp; then')
        );
        expect(capacity).toContain('mint_member "$heavy"');
        expect(capacity).toContain('mint_member "$light"');
    });

    it('proves the ops ingress policy in the netpol lane, with the honest probe before the apply', () => {
        const apply = netpol.indexOf('ops-collector-networkpolicy.yaml');
        expect(apply).toBeGreaterThan(-1);
        const honest = netpol.indexOf('reaches unrelated "$IP_OPS" 4318');
        expect(honest).toBeGreaterThan(-1);
        expect(honest).toBeLessThan(apply);
        expect(netpol).toMatch(/denied[\s\S]*unrelated[\s\S]*IP_OPS/);
        expect(netpol.slice(apply)).toMatch(/reaches dashboard "\$IP_OPS" 4318/);
        expect(netpol.slice(apply)).toMatch(/reaches unrelated "\$IP_OPS" 4318/);
    });
});

describe('kind lane credential-canary phase', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const raw = readRepoFile('scripts/test-k8s.sh');
    const phase = script.slice(script.indexOf('if selected_phase credential-canary; then'));

    it('is a valid --phase, listed after observability and sourced once, after bench', async () => {
        const result = await runAsync('bash', ['scripts/test-k8s.sh', '--help'], { cwd: REPO_ROOT });
        expect(result.stdout).toContain(
            '|mcp|agent-action|replay|observability|credential-canary|drain|replicas|bench|claude-gateway|opencode-gateway]'
        );
        expect(raw.match(/scripts\/lanes\/k8s\/credential-canary\.sh/g)).toHaveLength(1);
        expect(raw.indexOf('. "$REPO/scripts/lanes/k8s/credential-canary.sh"')).toBeGreaterThan(
            raw.indexOf('. "$REPO/scripts/lanes/k8s/bench.sh"')
        );
    });

    it('plants no model credential into a Secret, probes the agent, reviewer and gate, and judges through the module', () => {
        expect(phase).not.toContain('kubectl patch secret');
        expect(phase).not.toContain('CANARY_SECRET');
        expect(phase).not.toContain('anthropic-api-key');
        expect(phase).toContain('CANARY_SURFACES=env,proc-environ,file');
        for (const target of ['agent 1000 claude/agent', 'reviewer 1002 claude/reviewer', 'gate - claude/gate']) {
            expect(phase).toContain(target);
        }
        expect(phase).toContain('scripts/credential-canary.mjs verdict');
        expect(phase).toContain('the canary fails a canary planted where the ratchet does not list it');
        expect(phase).toContain('GitHub App');
    });

    it('names each container its own probe and manifest files, because a pod shares /dev/shm and a root-owned file blocks the others', () => {
        const lane = readLaneScript('scripts/lanes/k8s/credential-canary.sh');
        expect(lane).toContain('"$2-$4"');
        expect(lane).toContain('node "$CANARY_DIR/$2-credential-canary.mjs"');
        expect(lane).toContain('"$CANARY_DIR/$2-canaries.json"');
        expect(lane).not.toContain('"$CANARY_DIR/credential-canary.mjs"');
        expect(lane).not.toContain('"$CANARY_DIR/canaries.json"');
    });

    it('puts each container its own copy of the probe and the manifest, and runs the probe from that copy', () => {
        const lane = readLaneScript('scripts/lanes/k8s/credential-canary.sh');
        const functions = ['canary_in', 'canary_put', 'canary_probe']
            .map((name) => lane.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0] ?? '')
            .join('\n');
        const dir = mkdtempSync(join(tmpdir(), 'k8s-canary-put-'));
        stubDirs.push(dir);
        const shm = join(dir, 'shm');
        const run = execFileSync(
            'bash',
            [
                '-c',
                `${functions}
mkdir "$CANARY_DIR"
bounded() { shift; "$@"; }
# kubectl exec <pod> -c <container> ... -- <argv>: a put runs its sh here, a probe is only recorded.
kubectl() {
    local container
    while [ "$#" -gt 0 ]; do case "$1" in -c) container=$2 ;; --) shift; break ;; esac; shift; done
    if [ "$1" = sh ]; then "$@"; else echo "$container $*" >>"$CALLS"; fi
}
printf probe >"$DIR/probe.mjs"
printf manifest >"$DIR/canaries.json"
for container in agent reviewer gate; do
    canary_put pod "$container" "$DIR/probe.mjs" credential-canary.mjs
    canary_put pod "$container" "$DIR/canaries.json" canaries.json
    canary_probe pod "$container" - vantage "$DIR/out-$container.json"
done
ls "$CANARY_DIR"`,
            ],
            {
                encoding: 'utf8',
                env: { ...process.env, CANARY_DIR: shm, DIR: dir, CALLS: join(dir, 'calls'), NAMESPACE: 'ns' },
            }
        );
        expect(run.split('\n').filter(Boolean)).toEqual(
            ['agent', 'reviewer', 'gate'].flatMap((c) => [`${c}-canaries.json`, `${c}-credential-canary.mjs`]).sort()
        );
        const calls = readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean);
        for (const container of ['agent', 'reviewer', 'gate']) {
            const call = calls.find((line) => line.startsWith(`${container} `)) ?? '';
            expect(call).toContain(
                `node ${shm}/${container}-credential-canary.mjs probe vantage ${shm}/${container}-canaries.json`
            );
        }
    });

    it('bounds every kubectl call and puts the plan back after the run', () => {
        const calls = phase
            .replace(/\\\n\s*/g, ' ')
            .split('\n')
            .filter((line) => !/^\s*(#|bad |ok )/.test(line))
            .filter((line) => /\bkubectl (exec|get|patch|delete|create)\b/.test(line));
        expect(calls.length).toBeGreaterThan(0);
        for (const line of calls) expect(line, line).toMatch(/bounded|--request-timeout/);
        expect(phase.indexOf('canary_cleanup\nfi')).toBeGreaterThan(phase.indexOf('\ncanary_run\n'));
        expect(phase).toContain("commit_plan canary-restore ''");
    });
});

describe('kind lane replay phase', () => {
    const script = readLaneScript('scripts/test-k8s.sh');
    const phase = script.slice(
        script.indexOf('if selected_phase replay; then'),
        script.indexOf('if selected_phase observability; then')
    );

    it('replays a finished task through the CLI with a model override and counts what it must not move', () => {
        expect(script.indexOf('if selected_phase replay; then')).toBeGreaterThan(-1);
        for (const needle of [
            'node cli/dist/index.js',
            'replay create',
            '--model lane-replay-model',
            '--wait',
            'lane-pushes.log',
            'git-receive-pack minted',
            'lane-gh-prs',
            'notification_event',
            "stream = 'replay-diff'",
            '/api/tasks',
            'lane_allowance_sql',
            'lane_usage_totals',
            'commit_plan replay-restore',
            'lane_api_stop',
        ]) {
            expect(phase, needle).toContain(needle);
        }
    });
});

describe('kind lane pod loss', () => {
    it('no k8s lane loses a pod gracefully', () => {
        const dir = join(REPO_ROOT, 'scripts/lanes/k8s');
        const graceful = readdirSync(dir)
            .filter((f) => f.endsWith('.sh'))
            .flatMap((f) =>
                readFileSync(join(dir, f), 'utf8')
                    .split('\n')
                    .filter((line) => /kubectl delete pod .*--grace-period=[1-9]/.test(line))
                    .map((line) => `${f}: ${line.trim()}`)
            );
        expect(graceful).toEqual([]);
    });
});
