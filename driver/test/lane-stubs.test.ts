import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT, readLaneScript, readRepoFile as read } from './fixtures/repo-files.js';

/*
 * The lane stub executor images (scripts/test-jobs.sh, scripts/test-k8s.sh) only build where a
 * docker daemon lives, so these pins are the bytes that keep them on the task supervisor's agent
 * contract (driver/src/supervisor-contract.ts): node-owned mailbox mount points baked into the
 * image, and every executor stub started through scripts/stub-agent.sh, which beats the heartbeat,
 * honors a kill order and writes agent.exit — the real entrypoints' half of the contract.
 */

const MAILBOX =
    'mkdir -p /factory/in /factory/out /factory/export /factory/supervisor /factory/gate /factory/review /factory/binding && chown -R node:node /factory';
const COPY = 'COPY ctl-agent.cjs stub-agent.sh /usr/local/bin/\n';
// Issue #814: the driver starts every agent container as root, so every stub drops to node behind
// the tool broker, the executor images' own launcher.
const ENTRY = 'ENTRYPOINT ["/usr/local/bin/factory-launch","sh","/usr/local/bin/stub-agent.sh",';
const STAGE =
    'cp docker/executor-common/ctl-agent.cjs docker/executor-common/factory-launch.sh docker/executor-common/factory-tool.cjs \\\n' +
    '    docker/executor-common/tool-bash.sh scripts/stub-agent.sh scripts/lane-gh.sh scripts/lane-git-origin.mjs scripts/stub-runner.Dockerfile "$work/"';
const BASE = read('scripts/stub-runner.Dockerfile');

/** The one printf line that writes `target`. */
const dockerfile = (script: string, target: string): string => {
    const lines = script.split('\n').filter((l) => l.includes(`>${target}`));
    expect(lines).toHaveLength(1);
    return lines[0] ?? '';
};

describe('the lane stub executor images', () => {
    it('stand on one base that bakes the mailbox, the agent helpers and the tool isolation, and ends as node', () => {
        for (const needle of [
            COPY,
            MAILBOX,
            'chmod 0700 /factory/in /factory/out',
            'COPY factory-launch.sh /usr/local/bin/factory-launch\n',
            'COPY factory-tool.cjs /usr/local/lib/factory-tool/factory-tool.cjs\n',
            'COPY tool-bash.sh /usr/local/libexec/factory-tool/bash\n',
            'adduser -D -u 1001 -G node -h /home/factory-tool -s /bin/bash factory-tool',
            'addgroup -g 1002 factory-agent && addgroup node factory-agent',
            'chmod 2750 /run/factory-tool',
            'ln -s /bin/setpriv /usr/bin/setpriv',
            'COPY lane-gh.sh /usr/local/bin/gh\n',
            'chmod 0755 /usr/local/bin/factory-launch /usr/local/libexec/factory-tool/bash /usr/local/bin/gh',
        ]) {
            expect(BASE, needle).toContain(needle);
        }
        expect(BASE.trimEnd().endsWith('USER node')).toBe(true);
    });

    it('stages the lane origin script into the stub image build context', () => {
        expect(BASE).toContain('COPY lane-git-origin.mjs /usr/local/bin/lane-git-origin.mjs\n');
        expect(BASE).toContain('test -x "$(git --exec-path)/git-http-backend"');
    });

    it('test-jobs: every executor stub builds on that base and starts through factory-launch and stub-agent.sh', () => {
        const script = readLaneScript('scripts/test-jobs.sh');
        expect(script).toContain(STAGE);
        expect(script).toContain('-f "$work/stub-runner.Dockerfile"');
        expect(script.indexOf(STAGE)).toBeLessThan(script.indexOf('-f "$work/stub-runner.Dockerfile"'));
        for (const target of [
            '"$work/Dockerfile.ok"',
            '"$work/Dockerfile.fail"',
            '"$work/run/Dockerfile"',
            '"$work/acc/Dockerfile"',
        ]) {
            expect(dockerfile(script, target)).toContain(ENTRY);
        }
        // The acceptance phase runs the kind lane's own stub, so both lanes answer the same words.
        expect(script).toContain('cp scripts/k8s-stub.sh "$work/acc/stub.sh"');
        // The service stub is no agent: no supervisor watches it.
        expect(dockerfile(script, '"$work/svc/Dockerfile"')).not.toContain('stub-agent.sh');
    });

    it('test-k8s: the stub builds on that base and starts through factory-launch and stub-agent.sh', () => {
        const script = readLaneScript('scripts/test-k8s.sh');
        expect(script).toContain(STAGE);
        const line = dockerfile(script, '"$work/stub.Dockerfile"');
        expect(line).toContain(`${ENTRY}"sh","/stub.sh"]`);
        expect(script).toContain(
            'cp docker/executor-common/attempt-pair.cjs docker/executor-common/board-call.cjs docker/executor-common/connection-ask.cjs docker/executor-common/gateway-client.cjs docker/executor-common/skill-view.cjs docker/skills/factory-jira/jira.cjs docker/skills/factory-linear/linear.cjs docker/skills/factory-task-title/task-title.cjs "$work/"'
        );
        expect(line).toContain(
            'COPY attempt-pair.cjs board-call.cjs connection-ask.cjs skill-view.cjs jira.cjs linear.cjs task-title.cjs gateway-client.cjs lane-model-call.cjs lane-read-only-probe.cjs lane-subtask-probe.cjs fake-model-endpoint.mjs model-relay.cjs forward-rules.cjs lane-opencode-call.cjs /usr/local/bin/\\n'
        );
        // the stub's title branch calls the baked helper.
        expect(read('scripts/k8s-stub.sh')).toMatch(
            /\*factory-stub-title\*\)[\s\S]*node \/usr\/local\/bin\/task-title\.cjs/
        );
        expect(read('scripts/k8s-stub.sh')).not.toContain('factory-stub-github');
        expect(script.indexOf(STAGE)).toBeLessThan(script.indexOf('-f "$work/stub-runner.Dockerfile"'));
        expect(script.indexOf('-f "$work/stub-runner.Dockerfile"')).toBeLessThan(
            script.indexOf('-f "$work/stub.Dockerfile"')
        );
    });

    // A helper requires its neighbours from /usr/local/bin (or `./` beside it there): a stub image that
    // copies the helper without one of them fails only in the container, at require.
    it('every helper a stub image bakes carries each runner module it requires', () => {
        const copied = (script: string, cpNeedle: string): string[] => {
            const line = script.split('\n').find((l) => l.startsWith('cp ') && l.includes(cpNeedle)) ?? '';
            expect(line, cpNeedle).not.toBe('');
            return line.split(/\s+/).filter((w) => w.endsWith('.cjs'));
        };
        const local = /require\(\s*'(?:\.\/|\/usr\/local\/bin\/)([\w.-]+\.cjs)'\s*\)/g;
        for (const [lane, needle] of [
            ['scripts/test-k8s.sh', 'docker/skills/factory-task-title/task-title.cjs'],
        ] as const) {
            const sources = copied(readLaneScript(lane), needle);
            const baked = new Set(sources.map((s) => s.split('/').pop()));
            for (const source of sources) {
                for (const [, dep] of read(source).matchAll(local)) {
                    expect(baked, `${lane}: ${source} requires ${dep}`).toContain(dep);
                }
            }
        }
    });

    it('test-k8s: every pod runs the stub by its pushed registry ref, never the bare host name', () => {
        const script = readLaneScript('scripts/test-k8s.sh');
        expect(script).toContain('STUB_REF="$LANE_REGISTRY/echo-executor:$RELEASE"');
        expect(script).toContain('--set "driver.executorImages.claudeCode=$STUB_REF"');
        expect(script).toContain('--set "driver.executorImages.opencode=$STUB_REF"');
        expect(script).toContain('--image="$STUB_REF"');
        expect(script).toContain('"image":"$STUB_REF"');
        expect(script).toContain('image: $STUB_REF}');
        for (const bare of ['=$STUB_IMAGE"', '--image="$STUB_IMAGE"', '"image":"$STUB_IMAGE"', 'image: $STUB_IMAGE']) {
            expect(script).not.toContain(bare);
        }
    });
});

// Every spawn leads its own process group and is group-killed after its case, so a wrapper, its
// ctl-agent and its command never outlive the case. The ctl-agent is always the wrapper's child, so
// the only pid it can signal is that wrapper.
const spawned: ReturnType<typeof spawn>[] = [];
const dirs: string[] = [];
afterEach(() => {
    for (const child of spawned.splice(0)) {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
        try {
            process.kill(-child.pid, 'SIGKILL');
        } catch {
            // The whole group already ended.
        }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CASE_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 5000;
const POLL_MS = 20;

/** A temp copy of the wrapper beside ctl-agent.cjs, as the images lay them out, plus a mailbox. */
const sandbox = () => {
    const root = mkdtempSync(join(tmpdir(), 'lane-stub-'));
    dirs.push(root);
    const bin = join(root, 'bin');
    const inDir = join(root, 'in');
    const outDir = join(root, 'out');
    for (const dir of [bin, inDir, outDir]) mkdirSync(dir);
    copyFileSync(join(ROOT, 'scripts/stub-agent.sh'), join(bin, 'stub-agent.sh'));
    copyFileSync(join(ROOT, 'docker/executor-common/ctl-agent.cjs'), join(bin, 'ctl-agent.cjs'));
    return { wrapper: join(bin, 'stub-agent.sh'), inDir, outDir };
};

const run = (wrapper: string, args: string[], env: Record<string, string>) => {
    const child = spawn('/bin/sh', [wrapper, ...args], {
        env: { PATH: process.env.PATH ?? '', FACTORY_CTL_TICK_MS: '20', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
    });
    spawned.push(child);
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
    });
    const exited = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('stub-agent.sh did not exit')), EXIT_TIMEOUT_MS);
        child.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
        });
    });
    return { exited, stdout: () => stdout };
};

const whenFileExists = (path: string): Promise<void> =>
    new Promise((resolve, reject) => {
        const deadline = Date.now() + EXIT_TIMEOUT_MS;
        const poll = () => {
            if (existsSync(path)) return resolve();
            if (Date.now() > deadline) return reject(new Error(`${path} never appeared`));
            setTimeout(poll, POLL_MS);
        };
        poll();
    });

/** Each launch of `entry` in `script`, as its whole backslash-continued command. */
const launches = (script: string, entry: RegExp): string[] => {
    const lines = script.split('\n');
    return lines.flatMap((line, i) => {
        if (!entry.test(line)) return [];
        let start = i;
        while (start > 0 && lines[start - 1]?.trimEnd().endsWith('\\')) start--;
        return [lines.slice(start, i + 1).join('\n')];
    });
};

// On a native Linux daemon host.docker.internal is the bridge gateway, which a loopback
// listener never answers; scripts/test-jobs.sh resolves that address once into LANE_HOST.
describe('test-jobs: every host listener a container dials binds LANE_HOST', () => {
    const lane = readLaneScript('scripts/test-jobs.sh');
    // The expansion is split so no lint reads it as a template.
    const BOARD_BIND = ['"$', '{LANE_BOARD_BIND[@]}"'].join('');

    // A board binds LANE_HOST, with the public-bind hatch, or plain loopback when only host-side clients reach it;
    // server/test/test-jobs.options.test.ts boots each launch's env through the config loader under both hosts.
    it('every lane board binds LANE_HOST or loopback, nothing else', () => {
        const boards = launches(lane, /node server\/dist\/offline[\w-]*\.js/);
        expect(boards.length).toBeGreaterThanOrEqual(6);
        for (const board of boards) {
            const hosts = board.match(/\bHOST=\S+/g) ?? [];
            expect(hosts, board).toEqual(board.includes(BOARD_BIND) ? [] : ['HOST=127.0.0.1']);
        }
    });

    it('the board on $PORT, which containers dial through host.docker.internal, binds LANE_HOST', () => {
        const boards = launches(lane, /node server\/dist\/offline[\w-]*\.js/);
        for (const port of ['PORT="$PORT"']) {
            const on = boards.filter((b) => b.includes(port));
            expect(on.length, port).toBeGreaterThan(0);
            for (const board of on) expect(board).toContain(BOARD_BIND);
        }
    });

    it('every host driver listens on LANE_HOST', () => {
        const drivers = launches(lane, /node driver\/dist\/index\.js/);
        expect(drivers.length).toBeGreaterThanOrEqual(5);
        for (const driver of drivers) expect(driver).toContain('GATE_LISTEN_HOST="$LANE_HOST"');
    });

    it('the lane’s own clients reach the LANE_HOST boards there', () => {
        expect(lane).not.toMatch(/(BASE|JOB_BOARD_URL)="http:\/\/127\.0\.0\.1:\$(PORT|MINT_PORT|CAP_LIGHT_PORT|1)\b/);
        expect(lane).toContain('BASE="http://$LANE_HOST:$PORT"');
    });

    it('no host driver has a metrics port: the driver serves no scrape', () => {
        expect(lane).not.toContain('DRIVER_METRICS_PORT');
    });
});

describe('scripts/stub-agent.sh, run locally under /bin/sh', () => {
    it(
        "passes the command's output through and writes and re-raises its exit status",
        async () => {
            const box = sandbox();
            const child = run(box.wrapper, ['sh', '-c', 'echo stub-said; exit 3'], {
                FACTORY_CTL_IN: box.inDir,
                FACTORY_CTL_OUT: box.outDir,
            });
            expect(await child.exited).toBe(3);
            expect(child.stdout()).toBe('stub-said\n');
            expect(readFileSync(join(box.outDir, 'agent.exit'), 'utf8')).toBe('3\n');
            expect(existsSync(join(box.outDir, 'agent.exit.tmp'))).toBe(false);
        },
        CASE_TIMEOUT_MS
    );

    // #829: a helper TERMed while still between its fork and exec runs the shell's handler in the
    // child and swallows the signal; a bare `wait` on it then held PID 1, and the run, forever.
    it(
        'still ends and writes agent.exit when ctl-agent swallows the first TERM',
        async () => {
            const box = sandbox();
            writeFileSync(
                join(dirname(box.wrapper), 'ctl-agent.cjs'),
                "let terms = 0; process.on('SIGTERM', () => { if (++terms > 1) process.exit(143); });\n" +
                    "require('node:fs').writeFileSync(require('node:path').join(process.env.FACTORY_CTL_OUT, 'ctl-ready'), '');\n" +
                    'setInterval(() => {}, 1000);\n'
            );
            const ready = join(box.outDir, 'ctl-ready');
            const child = run(box.wrapper, ['sh', '-c', `while [ ! -e "${ready}" ]; do sleep 0.05; done; exit 6`], {
                FACTORY_CTL_IN: box.inDir,
                FACTORY_CTL_OUT: box.outDir,
            });
            expect(await child.exited).toBe(6);
            expect(readFileSync(join(box.outDir, 'agent.exit'), 'utf8')).toBe('6\n');
        },
        CASE_TIMEOUT_MS
    );

    it(
        'beats agent.alive and ends the command on a kill order',
        async () => {
            const box = sandbox();
            const started = Date.now();
            const child = run(box.wrapper, ['sleep', '30'], { FACTORY_CTL_IN: box.inDir, FACTORY_CTL_OUT: box.outDir });
            await whenFileExists(join(box.outDir, 'agent.alive'));
            writeFileSync(join(box.inDir, 'kill'), '');
            expect(await child.exited).toBe(143);
            expect(Date.now() - started).toBeLessThan(EXIT_TIMEOUT_MS);
            expect(readFileSync(join(box.outDir, 'agent.exit'), 'utf8')).toBe('143\n');
        },
        CASE_TIMEOUT_MS
    );

    // Issue #771's release: the agent starts only once the supervisor writes `go`, as the real
    // entrypoints do, and a Stop or kill order that lands first means it never starts.
    it(
        'starts the command only once the supervisor writes go',
        async () => {
            const box = sandbox();
            const ran = join(box.outDir, 'ran');
            const go = join(box.inDir, 'go');
            const child = run(box.wrapper, ['sh', '-c', `: > "${ran}"; exit 4`], {
                FACTORY_CTL_IN: box.inDir,
                FACTORY_CTL_OUT: box.outDir,
                FACTORY_CTL_GO: go,
            });
            await new Promise((resolve) => setTimeout(resolve, 600));
            expect(existsSync(ran)).toBe(false);
            writeFileSync(go, '');
            expect(await child.exited).toBe(4);
            expect(existsSync(ran)).toBe(true);
        },
        CASE_TIMEOUT_MS
    );

    it(
        'leaves quietly, running nothing, when a stop lands before go',
        async () => {
            const box = sandbox();
            const ran = join(box.outDir, 'ran');
            const child = run(box.wrapper, ['sh', '-c', `: > "${ran}"`], {
                FACTORY_CTL_IN: box.inDir,
                FACTORY_CTL_OUT: box.outDir,
                FACTORY_CTL_GO: join(box.inDir, 'go'),
            });
            writeFileSync(join(box.inDir, 'stop'), '');
            expect(await child.exited).toBe(0);
            expect(existsSync(ran)).toBe(false);
        },
        CASE_TIMEOUT_MS
    );

    it(
        'runs the command with no mailbox at all and writes nothing',
        async () => {
            const box = sandbox();
            const child = run(box.wrapper, ['sh', '-c', 'echo bare; exit 5'], {});
            expect(await child.exited).toBe(5);
            expect(child.stdout()).toBe('bare\n');
            expect(existsSync(join(box.outDir, 'agent.exit'))).toBe(false);
        },
        CASE_TIMEOUT_MS
    );
    // The lanes read a reviewer's tool identity from the review's output, which the board keeps: the
    // probe prints set or unset, never a credential's value. Here the shell is a plain one, so the tool
    // side sees what the CLI side does; the images' broker is what makes them differ.
    it(
        'review mode probes the tool shell and the CLI side, set or unset only',
        async () => {
            const box = sandbox();
            const uid = String(process.getuid?.());
            const held = run(box.wrapper, ['review', 'claude-executor', 'instructions'], {
                HOME: box.inDir,
                SHELL: '/bin/sh',
                RUNNER_LEASE_TOKEN: 'lease-value',
                OTEL_EXPORTER_OTLP_HEADERS: 'x-factory-ingest-token=otlp-value',
            });
            expect(await held.exited).toBe(0);
            expect(held.stdout()).toContain(`tool-uid=${uid} tool-lease=set tool-otlp=set\n`);
            expect(held.stdout()).toContain('cli-lease=set cli-otlp=set\n');
            expect(held.stdout()).not.toMatch(/lease-value|otlp-value/);
            expect(held.stdout().trimEnd().split('\n').at(-1)).toBe('VERDICT: CLEAN');
            const bare = run(box.wrapper, ['review', 'claude-executor', 'instructions'], { HOME: box.inDir });
            expect(await bare.exited).toBe(0);
            expect(bare.stdout()).toContain(`tool-uid=${uid} tool-lease=unset tool-otlp=unset\n`);
            expect(bare.stdout()).toContain('cli-lease=unset cli-otlp=unset\n');
        },
        CASE_TIMEOUT_MS
    );
});

describe('the kind recovery stub barrier', () => {
    it('blocks until released and lets a replacement observe the same release', async () => {
        const box = sandbox();
        const release = join(box.outDir, 'release');
        const args = ['sh', join(ROOT, 'scripts/k8s-stub.sh'), `prompt factory-stub-wait-${release} handover`];
        const child = run(box.wrapper, args, { HOSTNAME: 'first', CLAUDE_CODE_CONFIG_CONTENT: 'model-marker' });
        await whenFileExists(`${release}.ready-first`);
        expect(child.stdout()).not.toContain('released in');
        writeFileSync(release, '');
        expect(await child.exited).toBe(0);
        expect(child.stdout()).toContain('model-marker');
        expect(child.stdout()).toContain('released in first');
        const replacement = run(box.wrapper, args, { HOSTNAME: 'second' });
        expect(await replacement.exited).toBe(0);
        expect(replacement.stdout()).toContain('released in second');
    });

    it('fails instead of reporting success when the harness never releases it', async () => {
        const box = sandbox();
        const child = run(
            box.wrapper,
            ['sh', join(ROOT, 'scripts/k8s-stub.sh'), `factory-stub-wait-${box.outDir}/absent`],
            {
                FACTORY_STUB_TIMEOUT_SECONDS: '1',
            }
        );
        expect(await child.exited).toBe(1);
        expect(child.stdout()).not.toContain('released in');
    });

    it('reports the model credential names its env carries, empty when blanked and unset when absent', async () => {
        const box = sandbox();
        const child = run(box.wrapper, ['sh', join(ROOT, 'scripts/k8s-stub.sh'), 'prompt factory-stub-model-env'], {
            ANTHROPIC_API_KEY: 'lane-key',
            ANTHROPIC_BASE_URL: '',
        });
        expect(await child.exited).toBe(0);
        expect(child.stdout()).toContain('model-env key=lane-key base= bearer=unset\n');
    });

    it('counts the probe keys its env and its files carry', async () => {
        const box = sandbox();
        const scan = join(box.outDir, 'scan');
        mkdirSync(scan);
        writeFileSync(join(scan, 'leak.txt'), 'lane-probe-key-executor');
        const child = run(box.wrapper, ['sh', join(ROOT, 'scripts/k8s-stub.sh'), 'prompt factory-stub-key-scan'], {
            ANTHROPIC_API_KEY: 'fake-key',
            FACTORY_STUB_SCAN_DIRS: scan,
        });
        expect(await child.exited).toBe(0);
        expect(child.stdout()).toContain('key-scan env=1 files=1\n');
    });

    it('reports no probe key when none is present', async () => {
        const box = sandbox();
        const scan = join(box.outDir, 'scan');
        mkdirSync(scan);
        const child = run(box.wrapper, ['sh', join(ROOT, 'scripts/k8s-stub.sh'), 'prompt factory-stub-key-scan'], {
            FACTORY_STUB_SCAN_DIRS: scan,
        });
        expect(await child.exited).toBe(0);
        expect(child.stdout()).toContain('key-scan env=0 files=0\n');
    });

    it('test-k8s: the stub image bakes the read-only probe', () => {
        const script = readLaneScript('scripts/test-k8s.sh');
        expect(script).toContain('scripts/lane-read-only-probe.cjs');
        expect(dockerfile(script, '"$work/stub.Dockerfile"')).toContain('lane-read-only-probe.cjs');
        expect(read('scripts/k8s-stub.sh')).toMatch(/\*factory-stub-read-only\*\)[\s\S]*lane-read-only-probe\.cjs/);
    });

    it('test-k8s: the stub image bakes the model relay and the OpenCode call client', () => {
        const script = readLaneScript('scripts/test-k8s.sh');
        expect(script).toContain(
            'cp docker/executor-common/model-relay.cjs docker/executor-common/forward-rules.cjs scripts/lane-opencode-call.cjs "$work/"'
        );
        expect(dockerfile(script, '"$work/stub.Dockerfile"')).toContain(
            'model-relay.cjs forward-rules.cjs lane-opencode-call.cjs'
        );
        expect(read('scripts/k8s-stub.sh')).toMatch(
            /\*factory-stub-opencode-gateway\*\)[\s\S]*model-relay\.cjs[\s\S]*lane-opencode-call\.cjs/
        );
    });

    it('the stub starts the model relay with the supervisor socket a control proxy would give it', () => {
        // The stub image runs no control-proxy, so the relay falls back to a socket nothing creates and answers 503.
        expect(read('scripts/k8s-stub.sh')).toMatch(
            /FACTORY_CONTROL_SOCKET="\$FACTORY_CTL_OUT\/control\.sock" node \/usr\/local\/bin\/model-relay\.cjs &/
        );
    });

    // Issue #829: an agent that only leaves its ready file, so a lane counts its runs without holding it.
    it('passes straight through, leaving its ready file', async () => {
        const box = sandbox();
        const child = run(
            box.wrapper,
            ['sh', join(ROOT, 'scripts/k8s-stub.sh'), `factory-stub-pass-${box.outDir}/case.agent`],
            { HOSTNAME: 'only' }
        );
        expect(await child.exited).toBe(0);
        expect(existsSync(`${box.outDir}/case.agent.ready-only`)).toBe(true);
        expect(child.stdout()).toContain('passed in only');
    });

    // Issue #829: a takeover case holds the agent past the 120 s a plain wait allows.
    it('waits past the plain deadline when it is patient', async () => {
        const box = sandbox();
        const release = join(box.outDir, 'release');
        const stub = join(ROOT, 'scripts/k8s-stub.sh');
        const env = { HOSTNAME: 'first', FACTORY_STUB_TIMEOUT_SECONDS: '1' };
        const patient = run(box.wrapper, ['sh', stub, `factory-stub-patient factory-stub-wait-${release}`], env);
        await whenFileExists(`${release}.ready-first`);
        await new Promise((resolve) => setTimeout(resolve, 2500));
        writeFileSync(release, '');
        expect(await patient.exited).toBe(0);
        expect(patient.stdout()).toContain('released in first');
    });

    // Issue #822: a replacement runner on the tree a lost runner left finds that runner's mark and
    // the tree's head, so the lane can tell a restored tree from a re-synced one.
    it('marks the tree on a first run and reports the mark and head to a replacement', async () => {
        const box = sandbox();
        const tree = join(box.outDir, 'tree');
        execFileSync('git', ['init', '-q', '-b', 'main', tree]);
        execFileSync('git', [
            '-C',
            tree,
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@localhost',
            'commit',
            '-q',
            '--allow-empty',
            '-m',
            'the task base',
        ]);
        const release = join(box.outDir, 'release');
        const args = ['sh', join(ROOT, 'scripts/k8s-stub.sh'), `factory-stub-mark factory-stub-wait-${release} lost`];

        // The mark is down before the first run blocks: the lane disrupts it at its barrier.
        const first = run(box.wrapper, args, { HOSTNAME: 'first', WORKDIR: tree });
        await whenFileExists(`${release}.ready-first`);
        expect(readFileSync(join(tree, '.factory', 'stub-mark'), 'utf8')).toBe('first\n');
        writeFileSync(release, '');
        expect(await first.exited).toBe(0);
        expect(first.stdout()).toContain('released in first');

        const replacement = run(box.wrapper, args, { HOSTNAME: 'second', WORKDIR: tree });
        expect(await replacement.exited).toBe(0);
        expect(replacement.stdout()).toContain('mark kept from first head: the task base');
        expect(replacement.stdout()).not.toContain('released in');
    });

    // Issue #770: the kind control cases drive a Stop and a question through the supervisor.
    it('ends a stoppable wait on the supervisor’s Stop, and only a stoppable one', async () => {
        const box = sandbox();
        const release = join(box.outDir, 'release');
        const env = { HOSTNAME: 'first', FACTORY_CTL_IN: box.inDir, FACTORY_CTL_OUT: box.outDir };
        const stub = join(ROOT, 'scripts/k8s-stub.sh');
        const deaf = run(box.wrapper, ['sh', stub, `factory-stub-wait-${release}-deaf`], {
            ...env,
            FACTORY_STUB_TIMEOUT_SECONDS: '2',
        });
        const stoppable = run(box.wrapper, ['sh', stub, `factory-stub-stop factory-stub-wait-${release}`], env);
        await whenFileExists(`${release}.ready-first`);
        await whenFileExists(`${release}-deaf.ready-first`);
        writeFileSync(join(box.inDir, 'stop'), 'stop\n');
        expect(await stoppable.exited).toBe(0);
        expect(stoppable.stdout()).toContain('stopped in first');
        expect(await deaf.exited).toBe(1);
        expect(deaf.stdout()).not.toContain('stopped in');
    });

    it('asks one question through the mailbox after its delay, and goes on only once it is answered', async () => {
        const box = sandbox();
        const release = join(box.outDir, 'release');
        const env = { HOSTNAME: 'first', FACTORY_CTL_IN: box.inDir, FACTORY_CTL_OUT: box.outDir };
        const args = ['sh', join(ROOT, 'scripts/k8s-stub.sh'), `factory-stub-ask-1 factory-stub-wait-${release}`];
        const asked = performance.now();
        const child = run(box.wrapper, args, env);
        const question = join(box.outDir, 'questions', 'stub-first.json');
        await whenFileExists(question);
        expect(performance.now() - asked).toBeGreaterThanOrEqual(1000);
        expect(JSON.parse(readFileSync(question, 'utf8'))).toMatchObject({
            questionId: 'stub-first',
            questions: [{ options: [{ label: 'Red' }, { label: 'Blue' }] }],
        });
        expect(existsSync(`${release}.ready-first`)).toBe(false);
        mkdirSync(join(box.inDir, 'answers'));
        writeFileSync(join(box.inDir, 'answers', 'stub-first.json'), '{"state":"pending"}');
        writeFileSync(
            join(box.inDir, 'answers', 'stub-first.json'),
            JSON.stringify({ state: 'answered', answers: { 'Which colour should the report use?': 'Blue' } })
        );
        await whenFileExists(`${release}.ready-first`);
        writeFileSync(release, '');
        expect(await child.exited).toBe(0);
        expect(child.stdout()).toContain('ANSWER: {"state":"answered"');
        expect(child.stdout()).toContain('Blue');
    });

    it('fails when its question is settled any way but answered', async () => {
        const box = sandbox();
        const env = { HOSTNAME: 'first', FACTORY_CTL_IN: box.inDir, FACTORY_CTL_OUT: box.outDir };
        const child = run(box.wrapper, ['sh', join(ROOT, 'scripts/k8s-stub.sh'), 'factory-stub-ask-0'], env);
        await whenFileExists(join(box.outDir, 'questions', 'stub-first.json'));
        mkdirSync(join(box.inDir, 'answers'));
        writeFileSync(join(box.inDir, 'answers', 'stub-first.json'), '{"state":"cancelled"}');
        expect(await child.exited).toBe(1);
        expect(child.stdout()).toContain('ANSWER: {"state":"cancelled"}');
    });
});

// #829: the driver-kill lanes (test-jobs `driver-kill`, test-k8s `takeover`) need a commit to
// publish and a stand-in for `gh`, with state that survives the driver being killed.
describe('scripts/k8s-stub.sh factory-stub-commit', () => {
    it('leaves one lane-commit, of a file, on the task branch before any wait', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lane-commit-'));
        dirs.push(dir);
        execFileSync('git', ['init', '-q', '-b', 'main', dir]);
        const identity = ['-c', 'user.name=t', '-c', 'user.email=t@localhost'];
        execFileSync('git', ['-C', dir, ...identity, 'commit', '-q', '--allow-empty', '-m', 'the task base']);
        execFileSync('sh', [join(ROOT, 'scripts/k8s-stub.sh'), 'factory-stub-commit'], {
            env: { PATH: process.env.PATH ?? '', WORKDIR: dir },
        });
        const log = execFileSync('git', ['-C', dir, 'log', '--format=%s'], { encoding: 'utf8' });
        expect(log).toBe('lane-commit\nthe task base\n');
    });
});

// #1020: a task that changes nothing skips its gates, so a lane counting gate runs needs a change.
describe('scripts/k8s-stub.sh factory-stub-change', () => {
    it('writes one file into the task tree', () => {
        const dir = mkdtempSync(join(tmpdir(), 'lane-change-'));
        dirs.push(dir);
        execFileSync('sh', [join(ROOT, 'scripts/k8s-stub.sh'), 'factory-stub-change'], {
            env: { PATH: process.env.PATH ?? '', WORKDIR: dir },
        });
        expect(readFileSync(join(dir, 'lane-change'), 'utf8')).toBe('change\n');
    });
});

// The goal markers of the stub (BEL-961): a coordinator with a goal, the task that holds its start, a changed tree.
describe('scripts/k8s-stub.sh goal markers', () => {
    const stub = join(ROOT, 'scripts/k8s-stub.sh');
    const fixture = () => {
        const root = mkdtempSync(join(tmpdir(), 'lane-goal-'));
        dirs.push(root);
        const work = join(root, 'work');
        const scratch = join(root, 'scratch');
        const bin = join(root, 'bin');
        const control = join(root, 'ctl');
        for (const dir of [work, scratch, bin, join(control, 'in'), join(control, 'out')])
            mkdirSync(dir, { recursive: true });
        const git = (...args: string[]) =>
            execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
                encoding: 'utf8',
            });
        git('init', '-q', '-b', 'main');
        writeFileSync(join(work, 'note.txt'), 'x');
        git('add', '.');
        git('commit', '-q', '-m', 'base');
        // Stand-ins for the two modules of the image: the probe records what it saw, the relay only waits to be stopped.
        writeFileSync(join(bin, 'model-relay.cjs'), 'setTimeout(() => {}, 60000);\n');
        writeFileSync(
            join(bin, 'lane-subtask-probe.cjs'),
            `const fs = require('fs');
const change = fs.existsSync('${work}/lane-change') ? fs.readFileSync('${work}/lane-change', 'utf8').trim() : 'absent';
fs.appendFileSync('${scratch}/saw', process.argv.slice(2).join(' ') + '|' + change + '\\n');
fs.writeFileSync('${scratch}/.lane-goal', '{}');
console.log('goal probe: {"act":"start"}');
`
        );
        const env = {
            PATH: process.env.PATH ?? '',
            HOSTNAME: 'pod',
            WORKDIR: work,
            LANE_ST_SCRATCH: scratch,
            LANE_STUB_BIN: bin,
            LANE_GH_STATE: join(scratch, 'gh'),
            FACTORY_CTL_IN: join(control, 'in'),
            FACTORY_CTL_OUT: join(control, 'out'),
        };
        return { work, scratch, env, git };
    };
    const stubRun = (prompt: string, env: Record<string, string>) => {
        const child = spawn('sh', [stub, prompt], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        spawned.push(child);
        let out = '';
        child.stdout.on('data', (d: Buffer) => {
            out += d.toString();
        });
        const exited = new Promise<number | null>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('stub did not exit')), EXIT_TIMEOUT_MS);
            child.once('exit', (code) => {
                clearTimeout(timer);
                resolve(code);
            });
        });
        return { exited, stdout: () => out };
    };
    const until = async (condition: () => boolean) => {
        const deadline = Date.now() + EXIT_TIMEOUT_MS;
        while (!condition()) {
            if (Date.now() > deadline) throw new Error('the condition never held');
            await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
    };

    it('prints the pinned head only after its release, then asks', async () => {
        const { work, scratch, env, git } = fixture();
        const head = git('rev-parse', 'HEAD').trim();
        const child = stubRun('factory-stub-pinned-head factory-stub-ask-0', env);
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(child.stdout()).not.toContain('pinned head');
        expect(existsSync(join(env.FACTORY_CTL_OUT, 'questions'))).toBe(false);
        // A change the checkout does not have yet: the pin says so; nothing pushed meanwhile moves the head.
        writeFileSync(join(scratch, '.lane-st-go-start'), '');
        await until(() => child.stdout().includes('pinned head'));
        expect(child.stdout()).toContain(`pinned head ${head} change=absent\n`);
        await whenFileExists(join(env.FACTORY_CTL_OUT, 'questions', 'stub-pod.json'));
        mkdirSync(join(env.FACTORY_CTL_IN, 'answers'));
        writeFileSync(join(env.FACTORY_CTL_IN, 'answers', 'stub-pod.json'), '{"state":"answered"}');
        expect(await child.exited).toBe(0);
        expect(child.stdout()).toContain('ANSWER: ');
        writeFileSync(join(work, 'lane-change'), 'x');
        const again = stubRun('factory-stub-pinned-head', env);
        expect(await again.exited).toBe(0);
        expect(again.stdout()).toContain(`pinned head ${head} change=present\n`);
    });

    it('says unread, not absent, for a checkout it could not read', async () => {
        const { scratch, env } = fixture();
        writeFileSync(join(scratch, '.lane-st-go-start'), '');
        const child = stubRun('factory-stub-pinned-head', { ...env, WORKDIR: join(scratch, 'nowhere') });
        expect(await child.exited).toBe(0);
        expect(child.stdout()).toContain('pinned head unread change=unread\n');
    });

    it('ends non-zero when it is never released', async () => {
        const { env } = fixture();
        const child = stubRun('factory-stub-pinned-head', { ...env, FACTORY_STUB_TIMEOUT_SECONDS: '1' });
        expect(await child.exited).toBe(1);
        expect(child.stdout()).not.toContain('pinned head');
    });

    it('a changed tree is there before the goal role runs, and is not written again in the next run', async () => {
        const { work, scratch, env } = fixture();
        const first = stubRun(
            'factory-stub-change factory-stub-goal-run factory-stub-goal-repos=acme/web,acme/api',
            env
        );
        expect(await first.exited).toBe(0);
        expect(first.stdout()).toContain('goal tree branch=main head=');
        expect(first.stdout()).toContain('change=change prs=0\n');
        expect(readFileSync(join(scratch, 'saw'), 'utf8')).toBe('goal acme/web acme/api|change\n');
        // The board's own follow-up: no marker of ours, only the goal file the first run left.
        writeFileSync(join(work, 'lane-change'), 'edited\n');
        mkdirSync(env.LANE_GH_STATE);
        writeFileSync(join(env.LANE_GH_STATE, 'lane-gh-prs'), 'factory/x https://example.test/pull/1\n');
        const second = stubRun('Factory: your wait is over factory-stub-change', env);
        expect(await second.exited).toBe(0);
        expect(second.stdout()).toContain('change=edited prs=1\n');
        expect(readFileSync(join(scratch, 'saw'), 'utf8')).toBe('goal acme/web acme/api|change\ngoal |edited\n');
        expect(readFileSync(join(work, 'lane-change'), 'utf8')).toBe('edited\n');
    });

    it('no stub marker of the goal is the beginning of another', () => {
        const text = read('scripts/k8s-stub.sh');
        const markers = new Set(
            [...text.matchAll(/(?:\*|grep -q )(factory-stub-[a-z0-9-]+?)-?(?:\*|\)|;| \]|\n)/g)].map(
                (m) => m[1] as string
            )
        );
        const goal = [
            'factory-stub-goal-run',
            'factory-stub-goal-repos',
            'factory-stub-pinned-head',
            'factory-stub-subtask-gated',
            'factory-stub-subtask-sibling',
        ];
        for (const marker of goal) {
            expect(markers.has(marker) || text.includes(marker), marker).toBe(true);
            for (const other of markers) {
                if (other === marker) continue;
                expect(other.startsWith(marker), `${other} begins with ${marker}`).toBe(false);
                expect(marker.includes(other), `${marker} holds ${other}`).toBe(false);
            }
        }
    });
});

// #779: the acceptance lanes need a runner that leaves a transcript on the volume, as the real CLI does.
describe('scripts/k8s-stub.sh factory-stub-transcript', () => {
    const stub = join(ROOT, 'scripts/k8s-stub.sh');
    const fixture = () => {
        const root = mkdtempSync(join(tmpdir(), 'lane-transcript-'));
        dirs.push(root);
        const store = join(root, 'store');
        const env = {
            PATH: process.env.PATH ?? '',
            WORKDIR: '/task/work.tree/repo',
            FACTORY_TRANSCRIPT_DIR: store,
            BELLOWS_SESSION_ID: 'sess-1',
        };
        const file = join(store, 'projects', '-task-work-tree-repo', 'sess-1.jsonl');
        return { store, env, file };
    };

    it('tops the session file up to n records under the working directory\u2019s project segment, then marks ready', () => {
        const { store, env, file } = fixture();
        execFileSync('sh', [stub, 'factory-stub-transcript-3'], { env });
        const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
        expect(lines.map((l) => JSON.parse(l).uuid)).toEqual(['stub-record-1', 'stub-record-2', 'stub-record-3']);
        expect(existsSync(join(store, 'stub-transcript-ready'))).toBe(true);
        execFileSync('sh', [stub, 'factory-stub-transcript-3'], { env });
        expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toHaveLength(3);
        execFileSync('sh', [stub, 'factory-stub-transcript-5'], { env });
        expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toHaveLength(5);
    });

    it('fails instead of reporting success when the records cannot be written', () => {
        const { store, env } = fixture();
        writeFileSync(store, 'a file where the store directory should be');
        expect(() => execFileSync('sh', [stub, 'factory-stub-transcript-1'], { env, stdio: 'pipe' })).toThrow();
    });

    it('ends non-zero on factory-stub-fail, after its records', () => {
        const { env, file } = fixture();
        let code: number | null = 0;
        try {
            execFileSync('sh', [stub, 'factory-stub-transcript-1 factory-stub-fail'], { env, stdio: 'pipe' });
        } catch (e) {
            code = (e as { status: number }).status;
        }
        expect(code).toBe(1);
        expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toHaveLength(1);
    });

    it('fails only the first run on a volume under factory-stub-fail-once', () => {
        const { store, env } = fixture();
        mkdirSync(store, { recursive: true });
        const attempt = () => {
            try {
                execFileSync('sh', [stub, 'factory-stub-fail-once'], { env, stdio: 'pipe' });
                return 0;
            } catch (e) {
                return (e as { status: number }).status;
            }
        };
        expect([attempt(), attempt()]).toEqual([1, 0]);
    });
});

describe('scripts/lane-gh.sh, run locally under /bin/sh', () => {
    const gh = join(ROOT, 'scripts/lane-gh.sh');
    /** A state directory standing for /task/.lane-gh, and a working directory: where the stub keeps its state. */
    const fixture = () => {
        const root = mkdtempSync(join(tmpdir(), 'lane-gh-'));
        dirs.push(root);
        const origin = join(root, 'state');
        const tree = join(root, 'tree');
        mkdirSync(origin);
        mkdirSync(tree);
        const env = { ...process.env, LANE_GH_STATE: origin };
        const call = (...args: string[]) => {
            try {
                return {
                    code: 0,
                    out: execFileSync('sh', [gh, ...args], { cwd: tree, env, encoding: 'utf8', timeout: 10_000 }),
                };
            } catch (e) {
                return { code: (e as { status: number }).status, out: String((e as { stdout: Buffer }).stdout) };
            }
        };
        return { origin, tree, call, env };
    };

    it('has no PR until one is created, then answers the recorded URL and a main base', () => {
        const { call, origin } = fixture();
        const view = ['pr', 'view', 'task-1', '--json', 'url', '-q', '.url'];
        expect(call(...view).code).toBe(1);
        const created = call('pr', 'create', '--head', 'task-1', '--title', 't', '--body', 'b');
        expect(created.code).toBe(0);
        expect(created.out.trim()).toBe('https://github.com/factory-smoke/demo/pull/1');
        expect(call(...view)).toEqual({ code: 0, out: 'https://github.com/factory-smoke/demo/pull/1\n' });
        expect(call('pr', 'view', 'task-1', '--json', 'state,baseRefName', '-q', '.state').out).toBe('OPEN main\n');
        expect(call('pr', 'edit', 'task-1', '--base', 'release').code).toBe(0);
        expect(call('pr', 'view', 'task-1', '--json', 'state,baseRefName', '-q', '.state').out).toBe('OPEN release\n');
        expect(readFileSync(join(origin, 'lane-gh-prs'), 'utf8')).toBe(
            'task-1 https://github.com/factory-smoke/demo/pull/1\n'
        );
    });

    it('refuses what it does not know', () => {
        expect(fixture().call('repo', 'view').code).toBe(2);
    });

    it('holds a create at the hold file until released, and records it once', async () => {
        const { call, origin, tree, env } = fixture();
        writeFileSync(join(origin, 'lane-gh-hold'), '');
        const child = spawn('sh', [gh, 'pr', 'create', '--head', 'task-2', '--title', 't', '--body', 'b'], {
            cwd: tree,
            env,
            stdio: ['ignore', 'pipe', 'ignore'],
            detached: true,
        });
        spawned.push(child);
        const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
        await whenFileExists(join(origin, 'lane-gh-hold.ready'));
        expect(existsSync(join(origin, 'lane-gh-prs'))).toBe(false);
        writeFileSync(join(origin, 'lane-gh-hold.go'), '');
        expect(await exited).toBe(0);
        expect(readFileSync(join(origin, 'lane-gh-prs'), 'utf8')).toBe(
            'task-2 https://github.com/factory-smoke/demo/pull/1\n'
        );
        expect(call('pr', 'view', 'task-2', '--json', 'url', '-q', '.url').code).toBe(0);
    });
});

// #779: both acceptance phases judge the artifact read with this one verifier, and a read that did not
// answer is `unread`, never a verdict about the transcript.
describe('scripts/acceptance-transcript.mjs', () => {
    const records = (a: number, b: number): string => {
        let text = '';
        for (let i = a; i <= b; i++) {
            text += `${JSON.stringify({ type: 'user', uuid: `stub-record-${i}`, sessionId: 's', message: { role: 'user', content: `stub record ${i}` } })}\n`;
        }
        return text;
    };
    const judge = async (reply: (url: string) => { status: number; body: unknown }, args: string[]) => {
        const server = createServer((req, res) => {
            const { status, body } = reply(req.url ?? '');
            res.writeHead(status).end(typeof body === 'string' ? body : JSON.stringify(body));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        try {
            return await new Promise<string>((resolve, reject) => {
                const child = spawn('node', [
                    join(ROOT, 'scripts/acceptance-transcript.mjs'),
                    `http://127.0.0.1:${port}/artifacts`,
                    's',
                    ...args,
                ]);
                let out = '';
                child.stdout.on('data', (d) => (out += d));
                child.on('error', reject);
                child.on('close', () => resolve(out));
            });
        } finally {
            server.close();
        }
    };
    const page = (first: number, last: number) => {
        const text = records(first, last);
        const offset = Buffer.byteLength(records(1, first - 1));
        return {
            status: 200,
            body: {
                streams: [{ attempt: 1, state: 'complete' }],
                segments: [{ state: 'ok', offset, length: Buffer.byteLength(text), text }],
            },
        };
    };

    it('says exact for the records read whole, from the byte where the first begins', async () => {
        expect(await judge(() => page(1, 3), ['1', '3'])).toBe('exact');
        expect(await judge(() => page(3, 4), ['3', '4'])).toBe('exact');
    });

    it('says bad for other records, and unread for a refused or malformed read', async () => {
        expect(await judge(() => page(1, 2), ['1', '3'])).toMatch(/^bad:/);
        expect(await judge(() => ({ status: 503, body: {} }), ['1', '3'])).toBe('unread: status 503');
        expect(await judge(() => ({ status: 200, body: 'not json' }), ['1', '3'])).toBe('unread: malformed body');
    });

    it('before-loss says short only for a confirmed partial store; all records, or a failed read, never proceed', async () => {
        const open = (a: number, b: number) => {
            const text = records(a, b);
            return {
                status: 200,
                body: {
                    streams: [{ attempt: 1, state: 'open' }],
                    segments: a > b ? [] : [{ state: 'ok', offset: 0, length: Buffer.byteLength(text), text }],
                },
            };
        };
        expect(await judge(() => open(1, 2), ['1', '3', 'before-loss'])).toBe('short');
        expect(await judge(() => open(1, 0), ['1', '3', 'before-loss'])).toBe('short');
        expect(await judge(() => open(1, 3), ['1', '3', 'before-loss'])).toMatch(/^bad: inconclusive:/);
        expect(await judge(() => ({ status: 503, body: {} }), ['1', '3', 'before-loss'])).toBe('unread: status 503');
        expect(await judge(() => ({ status: 200, body: 'not json' }), ['1', '3', 'before-loss'])).toBe(
            'unread: malformed body'
        );
        const segment = (s: object) => ({
            status: 200,
            body: { streams: [{ attempt: 1, state: 'open' }], segments: [s] },
        });
        expect(await judge(() => segment({ state: 'unreadable', offset: 0 }), ['1', '3', 'before-loss'])).toBe(
            'unread: malformed body'
        );
        expect(await judge(() => segment({ state: 'deleted', offset: 0 }), ['1', '3', 'before-loss'])).toBe(
            'unread: malformed body'
        );
        expect(await judge(() => segment({ state: 'deleted', offset: 0, length: 9 }), ['1', '3', 'before-loss'])).toBe(
            'unread: a segment was deleted'
        );
    });

    it('says unread, never exact, for a body whose streams, segments or cursor are misshapen', async () => {
        const good = page(1, 3).body;
        const text = records(1, 3);
        const segment = { state: 'ok', offset: 0, length: Buffer.byteLength(text), text };
        const bodies: Record<string, unknown> = {
            'a stream without an attempt': { ...good, streams: [{ state: 'complete' }] },
            'a stream without a state': { ...good, streams: [{ attempt: 1 }] },
            'a non-object stream': { ...good, streams: ['complete'] },
            'a segment without a length': { ...good, segments: [{ state: 'ok', offset: 0, text }] },
            'a segment with a wrong length': { ...good, segments: [{ ...segment, length: 1 }] },
            'a segment with a fractional offset': { ...good, segments: [{ ...segment, offset: 0.5 }] },
            'a non-object segment': { ...good, segments: [null] },
            'a zero cursor': { ...good, nextCursor: 0 },
            'an object cursor': { ...good, nextCursor: {} },
        };
        for (const [name, body] of Object.entries(bodies)) {
            expect(await judge(() => ({ status: 200, body }), ['1', '3']), name).toMatch(/^unread:/);
        }
    });

    it('says unread when the page limit ends the read with a cursor still pending', async () => {
        const body = { ...page(1, 3).body, nextCursor: 'more' };
        expect(await judge(() => ({ status: 200, body }), ['1', '3'])).toMatch(/^unread:.*page limit/);
    });
});

// #779: the job reads of the acceptance phases are judged by shape; a failed or misshapen read is `unread`.
describe('scripts/acceptance-job.mjs', () => {
    const read = async (status: number, body: unknown, method: string, kind: string) => {
        const server = createServer((_req, res) => {
            res.writeHead(status).end(typeof body === 'string' ? body : JSON.stringify(body));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        try {
            return await new Promise<string>((resolve, reject) => {
                const child = spawn('node', [
                    join(ROOT, 'scripts/acceptance-job.mjs'),
                    method,
                    `http://127.0.0.1:${port}/api/jobs/x`,
                    kind,
                ]);
                let out = '';
                child.stdout.on('data', (d) => (out += d));
                child.on('error', reject);
                child.on('close', () => resolve(out));
            });
        } finally {
            server.close();
        }
    };
    const job = { status: 'succeeded', attempts: 1, interruptions: [] };

    it('prints the brief of a well-formed job, with its first interruption', async () => {
        expect(await read(200, job, 'GET', 'brief')).toBe('succeeded|1|0||');
        const hit = { ...job, interruptions: [{ claimSeq: 1, reason: 'infrastructure loss: x' }] };
        expect(await read(200, hit, 'GET', 'brief')).toBe('succeeded|1|1|1|infrastructure loss: x');
    });

    it.each([
        ['no interruptions', { status: 'succeeded', attempts: 1 }],
        ['an object for interruptions', { ...job, interruptions: {} }],
        ['an interruption without a claimSeq', { ...job, interruptions: [{ reason: 'r' }] }],
        ['an object status', { ...job, status: {} }],
        ['a string attempts', { ...job, attempts: '1' }],
        ['an array body', []],
    ])('says unread for a job with %s', async (_name, body) => {
        expect(await read(200, body, 'GET', 'brief')).toMatch(/^unread:/);
    });

    it('says unread for a refused read and for a body that is not JSON', async () => {
        expect(await read(503, job, 'GET', 'brief')).toBe('unread: status 503');
        expect(await read(200, 'nope', 'GET', 'brief')).toBe('unread: malformed body');
    });

    it('reads a session and a failure cause only when they are non-empty strings', async () => {
        expect(await read(200, { sessionId: 's1' }, 'GET', 'session')).toBe('s1');
        expect(await read(200, { sessionId: {} }, 'GET', 'session')).toMatch(/^unread:/);
        expect(await read(200, { failureKind: 'agent_exit' }, 'GET', 'cause')).toBe('agent_exit');
        expect(await read(200, { failureKind: {} }, 'GET', 'cause')).toMatch(/^unread:/);
        expect(await read(200, {}, 'GET', 'cause')).toMatch(/^unread:/);
    });

    it('takes an id from a 201 only, as a string', async () => {
        expect(await read(201, { id: 'j1' }, 'POST', 'id')).toBe('j1');
        expect(await read(201, { id: {} }, 'POST', 'id')).toMatch(/^unread:/);
        expect(await read(201, {}, 'POST', 'id')).toMatch(/^unread:/);
        expect(await read(409, { error: 'no' }, 'POST', 'id')).toMatch(/^refused: 409/);
    });

    const node = (taskId: string, parentTaskId: string | null, kind = 'task', repo: string | null = null) => ({
        taskId,
        parentTaskId,
        kind,
        repo,
    });
    const tree = {
        tasks: [
            node('t0', null),
            node('t1', 't0', 'task', 'acme/api'),
            node('t2', 't0', 'task', 'acme/web'),
            node('t3', 't2', 'subtask', 'acme/web'),
        ],
    };

    it('prints depth, kind, repository and parent of every task in a tree', async () => {
        expect(await read(200, tree, 'GET', 'tree')).toBe(
            ['0 task - - t0', '1 task acme/api t0 t1', '1 task acme/web t0 t2', '2 subtask acme/web t2 t3'].join('\n')
        );
    });

    it.each([
        ['a missing parent', { tasks: [node('t0', null), node('t1', 'nobody')] }],
        ['a circle', { tasks: [node('t0', null), node('t1', 't2'), node('t2', 't1')] }],
        ['two tops', { tasks: [node('t0', null), node('t1', null)] }],
        ['no top', { tasks: [node('t1', 't2'), node('t2', 't1')] }],
        ['no task', { tasks: [] }],
        ['tasks that is no array', { tasks: {} }],
        ['an id that is no text', { tasks: [{ ...node('t0', null), taskId: 7 }] }],
        ['a kind that is no text', { tasks: [{ ...node('t0', null), kind: null }] }],
        ['a repo that is a number', { tasks: [{ ...node('t0', null), repo: 3 }] }],
        ['a parent that is a number', { tasks: [node('t0', null), { ...node('t1', 't0'), parentTaskId: 3 }] }],
    ])('says unread for a tree with %s', async (_name, body) => {
        expect(await read(200, body, 'GET', 'tree')).toMatch(/^unread:/);
    });

    it('says unread for a refused tree read', async () => {
        expect(await read(503, tree, 'GET', 'tree')).toBe('unread: status 503');
    });
});

describe('scripts/k8s-stub.sh factory-stub-sleep (issue #831)', () => {
    const stub = join(ROOT, 'scripts/k8s-stub.sh');
    // The stub's `sleep` counts monotonic time; a wall clock stepped mid-run reads it short.
    const sleepRun = (command: string) => {
        const started = performance.now();
        const run = spawnSync('sh', [stub, command], {
            encoding: 'utf8',
            env: { ...process.env, HOSTNAME: 'bench-pod' },
        });
        return { run, seconds: (performance.now() - started) / 1000 };
    };

    it('holds for the named seconds, says where it slept and exits 0', () => {
        const { run, seconds } = sleepRun('factory-stub-sleep-1');
        expect(run.status).toBe(0);
        expect(run.stdout).toContain('slept in bench-pod');
        expect(seconds).toBeGreaterThanOrEqual(1);
    });

    it('refuses a marker with no number', () => {
        const { run } = sleepRun('factory-stub-sleep-');
        expect(run.status).toBe(1);
        expect(run.stdout).not.toContain('slept in');
    });
});

describe('lane scripts and model credentials', () => {
    // The driver imports nothing from core, so this copy is pinned to core's list (`isModelEnvName`) below.
    const MODEL_ENV_NAMES = [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'OPENAI_API_KEY',
        'OPENROUTER_API_KEY',
        'OPENAI_COMPATIBLE_API_KEY',
        'ANTHROPIC_BASE_URL',
        'OPENAI_BASE_URL',
        'OPENROUTER_BASE_URL',
        'ANTHROPIC_BEDROCK_BASE_URL',
        'ANTHROPIC_VERTEX_BASE_URL',
        'CLAUDE_CODE_USE_BEDROCK',
        'CLAUDE_CODE_USE_VERTEX',
        'CLAUDE_CODE_USE_FOUNDRY',
    ];

    /** Every shell statement that mentions `/api/env/`: from the match to the first newline outside quotes and not continued. */
    const envStatements = (text: string): string[] => {
        const found: string[] = [];
        for (let at = text.indexOf('/api/env/'); at !== -1; at = text.indexOf('/api/env/', at + 1)) {
            let quote = '';
            let end = at;
            for (; end < text.length; end += 1) {
                const ch = text[end];
                if (ch === '\\') end += 1;
                else if (quote) quote = ch === quote ? '' : quote;
                else if (ch === "'" || ch === '"') quote = ch;
                else if (ch === '\n') break;
            }
            found.push(text.slice(at, end));
        }
        return found;
    };

    it('lists the names core refuses in env writes', () => {
        const core = read('core/test/model-env-names.test.ts');
        expect([...core.matchAll(/'([A-Z][A-Z_]+)',/g)].map((m) => m[1])).toEqual(MODEL_ENV_NAMES);
    });

    it('finds a statement whose name sits on a later line', () => {
        const text = 'api PUT /api/env/org "{\\"vars\\":[\n{\\"name\\":\\"OPENROUTER_BASE_URL\\"}]}"\necho ok\n';
        expect(envStatements(text).join('\n')).toContain('OPENROUTER_BASE_URL');
    });

    it('never PUT a model credential or endpoint name to /api/env/', () => {
        const lanes = join(ROOT, 'scripts/lanes');
        const files = (readdirSync(lanes, { recursive: true }) as string[]).filter((f) => f.endsWith('.sh'));
        expect(files.length).toBeGreaterThan(0);
        const offenders = files.filter((f) =>
            envStatements(readFileSync(join(lanes, f), 'utf8')).some((statement) =>
                MODEL_ENV_NAMES.some((name) => statement.includes(name))
            )
        );
        expect(offenders).toEqual([]);
    });
});
