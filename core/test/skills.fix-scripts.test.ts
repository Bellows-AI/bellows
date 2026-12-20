import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The fix skill's host scripts: heavy.sh queues heavy commands behind a host-wide slot count, and
 * cleanup.sh tears down what one issue's run left running. Both run under sh against real
 * processes; docker, kind and git are fakes on PATH that log their argv.
 */

const skill = fileURLToPath(new URL('../../plugins/dev-toolkit/skills/fix/', import.meta.url));
const agents = fileURLToPath(new URL('../../plugins/dev-toolkit/agents/', import.meta.url));
const scripts = fileURLToPath(new URL('../../plugins/dev-toolkit/skills/fix/scripts/', import.meta.url));
const HEAVY = join(scripts, 'heavy.sh');
const CLEANUP = join(scripts, 'cleanup.sh');
const overlay = () => readFileSync(new URL('../../.claude/dev-toolkit.md', import.meta.url), 'utf8');
const codex = () => readFileSync(join(skill, 'review-codex.md'), 'utf8');

const dirs: string[] = [];
const children: ChildProcess[] = [];
const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'fix-scripts-'));
    dirs.push(dir);
    return dir;
};
afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const heavyEnv = (state: string, slots = 1) => ({
    ...process.env,
    FACTORY_HEAVY_DIR: state,
    FACTORY_HEAVY_SLOTS: String(slots),
    FACTORY_HEAVY_POLL: '0.1',
    // The host guard reads this machine's real load; the tests that exercise it fake the probe.
    FACTORY_HEAVY_GUARD: '0',
});
const startHeavy = (env: NodeJS.ProcessEnv, args: string[]) => {
    const child = spawn('sh', [HEAVY, ...args], { env, stdio: 'ignore' });
    children.push(child);
    const done = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    return { child, done };
};
const spawned = (child: ChildProcess) => new Promise((resolve) => child.once('spawn', resolve));
// A stand-in for `sleep` on the script's PATH. `sleep 5` is cleanup.sh's grace deadline: it runs until the
// script stops it (a bounded loop, so a script that waits on it still ends), logging when it starts and
// when it runs out unstopped. Any other call is a poll: its argument goes to <dir>/sleeps and `onPoll` decides when it returns.
const fakeSleep = (dir: string, onPoll: string) => {
    const log = join(dir, 'sentinel');
    const pidFile = join(dir, 'sentinel.pid');
    const path = join(dir, 'bin', 'sleep');
    writeFileSync(
        path,
        `#!/bin/sh
if [ "$1" = 5 ]; then
    echo started >> ${log}
    echo $$ > ${pidFile}
    i=0
    while [ $i -lt 200 ]; do /bin/sleep 0.05; i=$((i + 1)); done
    echo expired >> ${log}
    exit 0
fi
echo "$*" >> ${join(dir, 'sleeps')}
${onPoll}
`
    );
    chmodSync(path, 0o755);
    return {
        log,
        pidFile,
        alive: () => {
            try {
                process.kill(Number(readFileSync(pidFile, 'utf8')), 0);
                return true;
            } catch {
                return false;
            }
        },
    };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await sleep(50);
    expect(check()).toBe(true);
};
const deadPid = () => spawnSync('true').pid!;

describe('the fix skills', () => {
    it('name what a failed, empty or malformed read means, and test it', () => {
        expect(readFileSync(join(agents, 'implementer.md'), 'utf8')).toContain('**Unconfirmed reads.**');
        const planner = readFileSync(join(agents, 'fix-planner.md'), 'utf8').replace(/\s+/g, ' ');
        expect(planner).toContain('test the empty and the malformed case');
    });

    it('sweep a retired name in the practice and the fix skill', () => {
        for (const file of ['practice.md', 'SKILL.md']) {
            expect(readFileSync(join(skill, file), 'utf8'), file).toContain('**Sweep a retired name.**');
        }
    });

    it('record the review in the PR body and the report', () => {
        const practice = readFileSync(join(skill, 'practice.md'), 'utf8');
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        const flat = (text: string) => text.replace(/\s+/g, ' ');
        const from = (text: string, heading: string) => text.slice(text.indexOf(heading));
        expect(flat(practice)).toContain('**Review is the one step that does not skip.**');
        const gate = flat(from(practice, '## Local review gate'));
        expect(gate).toContain('- Reviewer: <subagent type or CLI>');
        expect(gate).toContain('## Review');
        for (const phrase of ['"The diff is small"', '"the task said work directly"', 'no reviewer', 'review failed']) {
            expect(flat(practice), phrase).toContain(phrase);
        }
        const ship = flat(from(fix, '## Phase 5 — Ship'));
        expect(ship).toContain('`## Review` section');
        expect(ship.indexOf('`## Review` section')).toBeLessThan(ship.indexOf('**Close line**'));
    });

    it('route heavy commands and cleanup through these scripts', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        expect(fix).toContain('`${CLAUDE_PLUGIN_ROOT}/skills/fix/scripts/heavy.sh`');
        expect(fix).toContain('`${CLAUDE_PLUGIN_ROOT}/skills/fix/scripts/cleanup.sh`');
        expect(fix).toContain('`sh CLEANUP <N>` run');
        expect(codex()).toContain('`sh HEAVY codex exec');
    });

    it('plug an issue source and a reviewer into one workflow', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        const github = readFileSync(
            new URL('../../plugins/dev-toolkit/trackers/github/README.md', import.meta.url),
            'utf8'
        );
        const linear = readFileSync(
            new URL('../../plugins/dev-toolkit/trackers/linear/README.md', import.meta.url),
            'utf8'
        );
        const jira = readFileSync(
            new URL('../../plugins/dev-toolkit/trackers/jira/README.md', import.meta.url),
            'utf8'
        );
        for (const step of ['**Fetch**', '**Close line**', '**File a follow-up**', '**After the PR**']) {
            expect(fix).toContain(step);
            expect(github).toContain(step);
            expect(linear).toContain(step);
            expect(jira).toContain(step);
        }
        expect(github).toContain('`Fixes #<N>`');
        expect(linear).toContain('`Fixes <REF>`');
        expect(jira).toContain('`Fixes <REF>`');
        for (const tracker of ['github', 'linear', 'jira']) {
            expect(fix).toContain('`${CLAUDE_PLUGIN_ROOT}/trackers/' + tracker + '/README.md`');
            expect(fix).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/' + tracker + '/fetch.sh');
            expect(fix).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/' + tracker + '/followup.sh');
        }
        expect(fix).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh');
        expect(fix).toContain('`${CLAUDE_PLUGIN_ROOT}/skills/fix/review-codex.md`');
    });

    it('hand a spec-shaped issue to spec-fix instead of planning it', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        // SPEC=yes is a routing verdict the fetch script already decided; fix never plans from a spec.
        expect(fix).toContain('`/dt:spec-fix`');
        // `STATE` is the one spelling every backend shares; the tracker's own only rides as RAW_STATE.
        expect(fix).toContain('`STATE` is `open` or `closed`');
        expect(fix).toContain('`RAW_STATE`');
    });

    it('iterate on the focused suite and run the full suite once, as the ship gate', () => {
        expect(overlay()).toContain('`sh HEAVY npx vitest run --changed $BASE`');
        expect(overlay()).toContain('The full `npm test` runs once, as the Phase 5 gate');
        expect(codex()).toContain('re-run the focused suite');
    });

    it('iterate on test:changed or one project, in AGENTS.md and both fix skills', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        expect(overlay()).toContain('`sh HEAVY npm run test:changed -- $BASE`');
        expect(fix).toContain("**Per slice, the slice's own reach; per issue, the branch's.**");
        expect(overlay()).toContain('`sh HEAVY npm run test:changed -- HEAD`');
        expect(fix).toContain('**Fresh runner images before the first slice that needs them.**');
        expect(overlay()).toContain('`npx vitest run --project <pkg>`');
        expect(readFileSync(new URL('../../.claude/skills/ui-fix/SKILL.md', import.meta.url), 'utf8')).toContain(
            '`npm run test:changed`'
        );
        expect(readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8')).toContain('npm run test:changed ');
    });

    it('fix a review finding by its class, sweep accepted classes and defer out-of-path defects', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        expect(fix).toContain('**Fix the class, not the line.**');
        expect(fix).toContain('`deferred: <ref>`');
        expect(fix).toContain("The cap is the user's to raise, never the run's.");
        expect(codex()).toContain('the sweep block');
        expect(codex()).toContain('No major issue means the round passes.');
        expect(codex()).toContain('only a major defect counts as a blocker');
        expect(readFileSync(join(agents, 'fix-planner.md'), 'utf8')).toContain('- **Hazards**:');
    });

    it('bound context: narrow reads, logs on disk, one wait, one implementer per commit, no context cap', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        const implementer = readFileSync(join(agents, 'implementer.md'), 'utf8');
        expect(fix).toContain('**Read narrowly, suites to disk, wait in one call.**');
        expect(fix).toContain('${CLAUDE_PLUGIN_ROOT}/agents/implementer.md');
        expect(implementer).toContain('**Read narrowly.**');
        expect(implementer).toContain('**Suite output stays on disk.**');
        expect(implementer).toContain('**Wait in one call.**');
        expect(fix).toContain('never two agents on the same\n  commit or tree');
        expect(fix).toContain('**Implementers are fresh `dt:implementer` agents, never forks.**');
        // A context cap made agents stop mid-task and lose what a handoff note did not carry.
        expect(fix).not.toContain('tokens of context.**');
        expect(fix).toContain('`<scratchpad>/diff-<N>-r<round>.patch`');
        expect(fix).toContain('`gh pr checks <PR_NUMBER> --watch');
    });

    it('land line comments through github-review-fix, with a fallback', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        // Phase 6 names the shipped skill for line comments instead of hand-rolling every reply.
        expect(fix).toContain('/dt:github-review-fix <PR_NUMBER>');
        // The hand-rolled reply survives only for the case the skill cannot run.
        expect(fix).toContain('`gh` or `jq` missing, or its `status` step fails twice');
    });

    it('rerun a failed lane only after a reproducing test or an environmental verdict', () => {
        expect(overlay()).toContain('**A failed lane is not rerun to find its cause.**');
        expect(overlay()).toContain('The same case failing twice is never environmental: reproduce it.');
    });

    it('brief agents with one spec, keep plans on disk, revise them, and hand off only a stuck agent', () => {
        const fix = readFileSync(join(skill, 'SKILL.md'), 'utf8');
        for (const rule of [
            '**Brief contract.**',
            '**Handoff notes only for a stuck agent.**',
            '**Keep this conversation resumable.**',
            '**Revise, never re-plan from scratch.**',
            '**Slices stay small.**',
            '**A class found in two rounds needs a redesign, not a third patch:**',
            '**Gate evidence names what it ran on.**',
            'Telling the user\n   after a merge is not asking.',
            'PLAN=`<scratchpad>/plan-<N>.md`',
        ])
            expect(fix).toContain(rule);
        expect(fix).not.toMatch(/~150 turns|~200K tokens/);
        expect(fix).not.toMatch(/CodeRabbit|Greptile/);
        const planner = readFileSync(join(agents, 'fix-planner.md'), 'utf8');
        expect(planner).toContain('tools: Read, Grep, Glob, Write');
        expect(planner).toContain('You write exactly one file: the plan path your brief names.');
        expect(codex()).toContain('The plan: read <PLAN, the plan file');
        expect(codex()).not.toContain('re-spawn the fix-planner');
    });

    it("count heavy.sh's host-kill rerun as the one environmental rerun", () => {
        expect(readFileSync(join(skill, 'SKILL.md'), 'utf8')).toContain(
            'That rerun is the one an environmental verdict allows — a second failure is real.'
        );
    });

    it('schedule no model check-ins on background agents', () => {
        // A 20-minute tick woke a 250-520K-token conversation ~100 times a week to report nothing.
        expect(readFileSync(join(skill, 'SKILL.md'), 'utf8')).not.toMatch(/send_later|every 20 minutes/);
    });
});

describe('heavy.sh', () => {
    it('passes stdin through and exits with the command status', () => {
        const run = spawnSync('sh', [HEAVY, 'sh', '-c', 'cat; exit 7'], { env: heavyEnv(scratch()), input: 'hi' });
        expect(run.stdout.toString()).toBe('hi');
        expect(run.status).toBe(7);
    });

    it.each([
        ['no command', [], {}],
        ['a zero slot count', ['true'], { FACTORY_HEAVY_SLOTS: '0' }],
        ['a non-numeric slot count', ['true'], { FACTORY_HEAVY_SLOTS: 'two' }],
    ])('refuses %s', (_label, args, extra) => {
        const run = spawnSync('sh', [HEAVY, ...args], { env: { ...heavyEnv(scratch()), ...extra } });
        expect(run.status).toBe(2);
    });

    it('runs one command at a time on a single slot', async () => {
        const dir = scratch();
        const log = join(dir, 'log');
        const step = `echo start >> ${log}; sleep 0.3; echo end >> ${log}`;
        const runs = [startHeavy(heavyEnv(join(dir, 'state')), ['sh', '-c', step])];
        await until(() => existsSync(log));
        runs.push(startHeavy(heavyEnv(join(dir, 'state')), ['sh', '-c', step]));
        expect(await Promise.all(runs.map((run) => run.done))).toEqual([0, 0]);
        expect(readFileSync(log, 'utf8')).toBe('start\nend\nstart\nend\n');
    });

    it('reclaims a slot whose holder died', () => {
        const state = scratch();
        writeFileSync(join(state, 'slot-1'), `${deadPid()}\tgone\n`);
        const run = spawnSync('sh', [HEAVY, 'true'], { env: heavyEnv(state), timeout: 5000 });
        expect(run.status).toBe(0);
        expect(existsSync(join(state, 'slot-1'))).toBe(false);
    });

    it('queues --exclusive behind a live holder and holds later shared claims behind it', async () => {
        const dir = scratch();
        const state = join(dir, 'state');
        const log = join(dir, 'log');
        mkdirSync(state);
        writeFileSync(join(state, 'slot-1'), `${process.pid}\tlive\n`);
        const exclusive = startHeavy(heavyEnv(state, 2), ['--exclusive', 'sh', '-c', `echo exclusive >> ${log}`]);
        await until(() => existsSync(join(state, 'exclusive-wait')));
        const shared = startHeavy(heavyEnv(state, 2), ['sh', '-c', `echo shared >> ${log}`]);
        await sleep(400);
        expect(existsSync(log)).toBe(false);
        rmSync(join(state, 'slot-1'));
        expect(await Promise.all([exclusive.done, shared.done])).toEqual([0, 0]);
        expect(readFileSync(log, 'utf8')).toBe('exclusive\nshared\n');
    });

    it('forwards a signal to the command and frees its slot', async () => {
        const state = scratch();
        const run = startHeavy(heavyEnv(state), ['sleep', '30']);
        await until(() => existsSync(join(state, 'slot-1')));
        await sleep(100);
        run.child.kill('SIGTERM');
        expect(await run.done).toBe(143);
        expect(existsSync(join(state, 'slot-1'))).toBe(false);
    });
});

describe('heavy.sh host guard', () => {
    // <load> <cores> <free %>, read by the probe on every check.
    const guarded = (dir: string, host: string, extra: NodeJS.ProcessEnv = {}) => {
        const probe = join(dir, 'host');
        writeFileSync(probe, host);
        return {
            probe,
            env: {
                ...heavyEnv(join(dir, 'state')),
                FACTORY_HEAVY_GUARD: '1',
                FACTORY_HEAVY_PROBE: `cat ${probe}`,
                FACTORY_HEAVY_SWEEP_UNDER: join(dir, 'checkouts/'),
                ...extra,
            },
        };
    };
    const runHeavy = (env: NodeJS.ProcessEnv, args: string[], cwd?: string) => {
        const child = spawn('sh', [HEAVY, ...args], { env, cwd, stdio: ['ignore', 'ignore', 'pipe'] });
        children.push(child);
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        const done = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
        return { child, done, stderr: () => stderr };
    };
    const lines = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []);

    it.each([
        ['load over twice the cores', '40 8 50', 'load 40 over 16'],
        ['low free memory', '1 8 5', 'free memory 5% under 15%'],
    ])('holds the slot while the host shows %s, then runs', async (_label, busy, reason) => {
        const dir = scratch();
        const log = join(dir, 'log');
        const { env, probe } = guarded(dir, busy);
        const run = runHeavy(env, ['sh', '-c', `echo ran >> ${log}`]);
        await until(() => run.stderr().includes(`holding the slot until the host settles (${reason})`));
        await sleep(300);
        expect(existsSync(log)).toBe(false);
        writeFileSync(probe, '1 8 50');
        expect(await run.done).toBe(0);
        expect(lines(log)).toEqual(['ran']);
    });

    it('runs anyway once the host wait is spent', async () => {
        const dir = scratch();
        const { env } = guarded(dir, '40 8 50', { FACTORY_HEAVY_HOST_WAIT: '0' });
        const run = runHeavy(env, ['true']);
        expect(await run.done).toBe(0);
        expect(run.stderr()).toContain('host still busy (load 40 over 16) after 0s; running anyway');
    });

    it.each([
        ['KILL', 137],
        ['TERM', 143],
    ])('reruns once a command the host killed with SIG%s', async (signal, code) => {
        const dir = scratch();
        const log = join(dir, 'log');
        const { env } = guarded(dir, '1 8 50');
        const run = runHeavy(env, ['sh', '-c', `echo ran >> ${log}; kill -${signal} $$`]);
        expect(await run.done).toBe(code);
        expect(lines(log)).toEqual(['ran', 'ran']);
        expect(run.stderr()).toContain(`exit ${code} and nobody signalled heavy.sh`);
    });

    it('never reruns an ordinary failure, a signalled run, or with the guard off', async () => {
        const dir = scratch();
        const log = join(dir, 'log');
        const { env } = guarded(dir, '1 8 50');
        expect(await runHeavy(env, ['sh', '-c', `echo fail >> ${log}; exit 1`]).done).toBe(1);
        expect(
            await runHeavy({ ...env, FACTORY_HEAVY_GUARD: '0' }, ['sh', '-c', `echo off >> ${log}; kill -KILL $$`]).done
        ).toBe(137);
        const signalled = runHeavy(env, ['sh', '-c', `echo signalled >> ${log}; sleep 30`]);
        await until(() => lines(log).includes('signalled'));
        signalled.child.kill('SIGTERM');
        expect(await signalled.done).toBe(143);
        await sleep(300);
        expect(lines(log)).toEqual(['fail', 'off', 'signalled']);
    });

    it('kills orphaned test runners before it claims, and spares ones with a live parent', async (ctx) => {
        const dir = scratch();
        const runner = join(dir, 'checkouts/repo/node_modules/vitest/runner.js');
        mkdirSync(join(dir, 'checkouts/repo/node_modules/vitest'), { recursive: true });
        writeFileSync(runner, 'setInterval(() => {}, 1000);\n');
        const titled = `process.title = 'node (vitest 99)'; setInterval(() => {}, 1000);`;
        // Started from a shell that exits at once, so each is reparented: an orphan.
        const orphan = (cmd: string) =>
            Number(spawnSync('sh', ['-c', `${cmd} >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' }).stdout.trim());
        const orphans = [orphan(`node -e "${titled}"`), orphan(`node ${runner}`)];
        const parented = spawn('node', ['-e', titled], { stdio: 'ignore' });
        children.push(parented);
        const ppid = (pid: number) =>
            spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
        // A zombie still answers `kill -0`: where PID 1 does not reap (a container's bare `sleep`), a killed
        // orphan stays one. Only a readable `Z` state counts as ended; a failed `ps` leaves the pid alive.
        const alive = (pid: number) => {
            if (spawnSync('kill', ['-0', String(pid)]).status !== 0) return false;
            const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
            return !(ps.status === 0 && ps.stdout.trim().startsWith('Z'));
        };
        for (let i = 0; i < 40 && !orphans.every((pid) => ppid(pid) === '1'); i++) await sleep(50);
        if (!orphans.every((pid) => ppid(pid) === '1')) {
            // A subreaper (some CI containers) adopts orphans instead of PID 1: not this host's shape.
            for (const pid of orphans) spawnSync('kill', ['-KILL', String(pid)]);
            ctx.skip();
        }
        await sleep(200);

        const { env } = guarded(dir, '1 8 50');
        const run = runHeavy(env, ['true']);
        expect(await run.done).toBe(0);
        expect(run.stderr()).toContain('killing orphaned test runners');
        await until(() => orphans.every((pid) => !alive(pid)));
        expect(alive(parented.pid!)).toBe(true);
    }, 15_000);

    // The default sweep root is the parent of the enclosing git repository, resolved from the working
    // directory — the directory that holds this checkout and its worktrees. Shared orphan scaffolding,
    // without the overrides the guarded() helper sets.
    const sweepEnv = (dir: string) => {
        const probe = join(dir, 'host');
        writeFileSync(probe, '1 8 50');
        return { ...heavyEnv(join(dir, 'state')), FACTORY_HEAVY_GUARD: '1', FACTORY_HEAVY_PROBE: `cat ${probe}` };
    };
    // Started from a shell that exits at once, so PID 1 adopts it. A subreaper (some CI containers)
    // adopts instead — not this host's shape; the caller skips.
    const startOrphan = async (ctx: { skip(): void }, cmd: string): Promise<number | null> => {
        const pid = Number(
            spawnSync('sh', ['-c', `${cmd} >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' }).stdout.trim()
        );
        const ppid = () => spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
        for (let i = 0; i < 40 && ppid() !== '1'; i++) await sleep(50);
        if (ppid() !== '1') {
            spawnSync('kill', ['-KILL', String(pid)]);
            ctx.skip();
            return null;
        }
        return pid;
    };
    // A zombie still answers `kill -0`; only a readable `Z` state counts as ended.
    const orphanAlive = (pid: number) => {
        if (spawnSync('kill', ['-0', String(pid)]).status !== 0) return false;
        const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
        return !(ps.status === 0 && ps.stdout.trim().startsWith('Z'));
    };

    it('sweeps the checkout’s parent directory by default, so a worktree sibling’s runners die too', async (ctx) => {
        const dir = scratch();
        // The sweep root is physical (`pwd -P`), so on a symlinked tmpdir (macOS /var/folders) the
        // orphan's command line must carry the resolved path for the sweep to match it.
        const checkouts = join(realpathSync(dir), 'checkouts');
        const repo = join(checkouts, 'repo');
        spawnSync('git', ['init', '-q', repo]);
        const runner = join(checkouts, 'repo-x/node_modules/vitest/runner.js');
        mkdirSync(join(checkouts, 'repo-x/node_modules/vitest'), { recursive: true });
        writeFileSync(runner, 'setInterval(() => {}, 1000);\n');
        const pid = await startOrphan(ctx, `node ${runner}`);
        if (pid === null) return;

        const run = runHeavy(sweepEnv(dir), ['true'], repo);
        expect(await run.done).toBe(0);
        expect(run.stderr()).toContain('killing orphaned test runners');
        await until(() => !orphanAlive(pid));
    }, 15_000);

    it('sweeps nothing by path outside a git checkout: an unconfirmed root never widens to /', async (ctx) => {
        const dir = scratch();
        const plain = join(dir, 'plain');
        mkdirSync(join(plain, 'vitest'), { recursive: true });
        const runner = join(plain, 'vitest/runner.js');
        writeFileSync(runner, 'setInterval(() => {}, 1000);\n');
        const pid = await startOrphan(ctx, `node ${runner}`);
        if (pid === null) return;

        const run = runHeavy(sweepEnv(dir), ['true'], plain);
        expect(await run.done).toBe(0);
        expect(run.stderr()).not.toContain('killing orphaned test runners');
        expect(orphanAlive(pid)).toBe(true);
        spawnSync('kill', ['-KILL', String(pid)]);
    }, 15_000);
});

describe('cleanup.sh', () => {
    const fakes = (dir: string, worktree: string, tag: string) => {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        const log = join(dir, 'calls');
        const fake = (name: string, body: string) => {
            writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n${body}\n`);
            chmodSync(join(bin, name), 0o755);
        };
        fake(
            'kind',
            `[ "$1 $2" = 'get clusters' ] && printf 'factory\\nfix${tag}\\nfix${tag}-lane\\nfix${tag}0\\n'; exit 0`
        );
        fake(
            'docker',
            [
                'case "$1 $2" in',
                `  'ps -a') case "$*" in *compose*) printf 'fix${tag}\\nfactory-ai\\n' ;; *) printf 'fix${tag}-pg\\nfix${tag}0-pg\\nfactory-ai-postgres-1\\n' ;; esac ;;`,
                `  'volume ls') printf 'fix${tag}-data\\nother\\n' ;;`,
                `  'network ls') printf 'fix${tag}\\nkind\\n' ;;`,
                'esac',
                'exit 0',
            ].join('\n')
        );
        fake('git', `printf 'worktree /elsewhere/repo\\nworktree ${worktree}\\nworktree ${worktree}0\\n'`);
        return { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, log };
    };

    it('refuses anything but an issue number or a lowercase tracker key', () => {
        for (const arg of [[], ['fix4242'], ['ENG-12'], ['eng'], ['eng-12-x'], ['4242\nx']])
            expect(spawnSync('sh', [CLEANUP, ...arg]).status, String(arg)).toBe(2);
    });

    it('resolves the repository root from its working directory', () => {
        const dir = scratch();
        mkdirSync(join(dir, 'scripts'));
        writeFileSync(join(dir, 'scripts/kind-cluster.sh'), '#!/bin/sh\nexit 0', { mode: 0o755 });
        // The repository's hook mirrors this repo's own: it prefers scripts/kind-cluster.sh and prints
        // the removal line the core cleanup used to print itself. It gets the raw tag and adds the
        // fix prefix itself.
        mkdirSync(join(dir, '.claude'));
        writeFileSync(
            join(dir, '.claude/dev-toolkit-cleanup.sh'),
            [
                '#!/bin/sh',
                'for c in $(kind get clusters 2>/dev/null | grep -E "^fix$1(-|$)"); do',
                '    echo "cleanup: sh $(pwd)/scripts/kind-cluster.sh delete $c"',
                '    sh "$(pwd)/scripts/kind-cluster.sh" delete "$c"',
                'done',
            ].join('\n'),
            { mode: 0o755 }
        );
        const { env } = fakes(dir, join(dir, 'repo-fix-4242'), '4242');
        const run = spawnSync('sh', [CLEANUP, '4242'], { cwd: dir, env, encoding: 'utf8' });
        // The script reads its root from the working directory, which a symlinked tmpdir (macOS /tmp)
        // resolves, and runs the hook there with the tag.
        expect(run.stdout).toContain(
            `cleanup: sh ${join(realpathSync(dir), 'scripts/kind-cluster.sh')} delete fix4242`
        );
    });

    it('runs the repository cleanup hook, passes its output through and folds its failure into the exit status', () => {
        const dir = scratch();
        const worktree = join(dir, 'repo-fix-4242');
        mkdirSync(worktree);
        mkdirSync(join(dir, '.claude'));
        writeFileSync(join(dir, '.claude/dev-toolkit-cleanup.sh'), '#!/bin/sh\necho "hook ran for $1"\nexit 1\n', {
            mode: 0o755,
        });
        const { env } = fakes(dir, worktree, '4242');
        const run = spawnSync('sh', [CLEANUP, '4242'], { cwd: dir, env, encoding: 'utf8' });
        // The hook gets the raw issue tag, never the fix<n> prefix it would otherwise double.
        expect(run.stdout).toContain(`cleanup: sh ${join(realpathSync(dir), '.claude/dev-toolkit-cleanup.sh')} 4242`);
        expect(run.stdout).toContain('hook ran for 4242');
        expect(run.stderr).toContain('cleanup: FAILED');
        expect(run.status).toBe(1);
    });

    // The real hook, against a kind whose cluster list shrinks as clusters are deleted: the hook's
    // scripts/kind-cluster.sh delete (which also removes the shared registry) runs for every
    // fix<n> cluster BEFORE the generic kind teardown, which by then has nothing left to catch.
    // A raw issue tag is what the hook documents, numeric or tracker-keyed.
    it('runs the real repository hook with the raw tag before the generic kind teardown', () => {
        for (const tag of ['4242', 'eng-12']) {
            const dir = scratch();
            mkdirSync(join(dir, '.claude'));
            mkdirSync(join(dir, 'scripts'));
            const bin = join(dir, 'bin');
            mkdirSync(bin);
            const log = join(dir, 'calls');
            writeFileSync(
                join(dir, '.claude/dev-toolkit-cleanup.sh'),
                readFileSync(new URL('../../.claude/dev-toolkit-cleanup.sh', import.meta.url))
            );
            writeFileSync(join(dir, 'scripts/kind-cluster.sh'), `#!/bin/sh\necho "kind-cluster $*" >> ${log}\n`, {
                mode: 0o755,
            });
            const state = join(dir, 'clusters');
            writeFileSync(state, `fix${tag}\nfix${tag}-lane\nfactory\nfix${tag}0\n`);
            writeFileSync(
                join(bin, 'kind'),
                [
                    '#!/bin/sh',
                    `case "$1 $2" in`,
                    `'get clusters') cat ${state} ;;`,
                    `'delete cluster') grep -vFx "$4" ${state} > ${state}.2 && mv ${state}.2 ${state} ;;`,
                    'esac',
                ].join('\n'),
                { mode: 0o755 }
            );
            const run = spawnSync('sh', [CLEANUP, tag], {
                cwd: dir,
                env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
                encoding: 'utf8',
            });
            expect(run.status).toBe(0);
            const calls = readFileSync(log, 'utf8');
            // The hook removed every fix<n> cluster through the repo's own helper.
            expect(calls).toContain(`kind-cluster delete fix${tag}`);
            expect(calls).toContain(`kind-cluster delete fix${tag}-lane`);
            // And the generic kind loop found nothing left: the hook's deletes came first.
            expect(calls).not.toContain('kind delete cluster');
            expect(calls).not.toContain(`delete fix${tag}0`);
        }
    });

    it.each(['4242', 'eng-42'])(
        'removes only what is named after issue %s and kills processes of its worktrees',
        async (tag) => {
            const dir = scratch();
            const worktree = join(dir, `repo-fix-${tag}`);
            const other = join(dir, `repo-fix-${tag}0`);
            mkdirSync(worktree);
            mkdirSync(other);
            const { env, log } = fakes(dir, worktree, tag);
            const keep = 'setInterval(() => {}, 1000)';
            const named = spawn('node', ['-e', keep, join(worktree, 'marker')], { stdio: 'ignore' });
            const inside = spawn('node', ['-e', keep], { cwd: worktree, stdio: 'ignore' });
            const sibling = spawn('node', ['-e', keep, join(other, 'marker')], { stdio: 'ignore' });
            children.push(named, inside, sibling);
            const exited = (child: ChildProcess) => new Promise((resolve) => child.on('exit', resolve));
            const killed = Promise.all([exited(named), exited(inside)]);
            await Promise.all([spawned(named), spawned(inside), spawned(sibling)]);
            // Poll sleeps return only once both victims are gone, so the wait ends after at most one poll
            // however loaded the host is; the deadline sentinel (`sleep 5`) is logged and must be stopped early.
            const sleeps = join(dir, 'sleeps');
            const sentinel = fakeSleep(
                dir,
                `for p in ${named.pid} ${inside.pid}; do while kill -0 $p 2>/dev/null; do /bin/sleep 0.05; done; done`
            );

            // Async, so the children's exits are reaped while the script still waits on them. The scratch
            // cwd keeps this repo's own hook (and scripts/kind-cluster.sh) out of the run.
            const run = spawn('sh', [CLEANUP, tag], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] });
            let stderr = '';
            run.stderr.on('data', (chunk: Buffer) => {
                stderr += chunk.toString();
            });
            expect(await exited(run), stderr).toBe(0);
            await killed;
            expect(sibling.exitCode).toBeNull();
            // Early exit: at most one poll (a sub-second sleep), and the 5 s deadline sentinel was stopped by the
            // script, not left to run out.
            const polls = existsSync(sleeps) ? readFileSync(sleeps, 'utf8').trim().split('\n') : [];
            expect(existsSync(sentinel.log) ? readFileSync(sentinel.log, 'utf8') : '').not.toContain('expired');
            expect(sentinel.alive(), 'a stray deadline sleep').toBe(false);
            expect(polls.length, polls.join(',')).toBeLessThanOrEqual(1);
            for (const poll of polls) expect(Number(poll), poll).toBeLessThan(1);

            const calls = readFileSync(log, 'utf8');
            for (const call of [
                `kind delete cluster --name fix${tag}`,
                `kind delete cluster --name fix${tag}-lane`,
                `docker compose -p fix${tag} down --volumes --remove-orphans`,
                `docker rm -f -v fix${tag}-pg`,
                `docker volume rm fix${tag}-data`,
                `docker network rm fix${tag}`,
            ])
                expect(calls).toContain(`${call}\n`);
            const removals = calls.split('\n').filter((line) => / (delete|rm|down) /.test(line));
            expect(removals).toHaveLength(6);
        },
        30_000
    );

    it('spends probe overhead from the 5 s grace instead of extending it', async () => {
        const dir = scratch();
        const worktree = join(dir, 'repo-fix-4242');
        mkdirSync(worktree);
        const { env } = fakes(dir, worktree, '4242');
        // A victim that ignores TERM: only the KILL ends it.
        const stubborn = spawn(
            'node',
            ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
            { cwd: worktree, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        children.push(stubborn);
        const killed = new Promise((resolve) => stubborn.on('exit', resolve));
        await new Promise((resolve) => stubborn.stdout?.once('data', resolve));
        // The first poll is where the 5 s run out: the fake ends the deadline sentinel and waits until it is gone.
        const sentinel = fakeSleep(
            dir,
            `while [ ! -s ${join(dir, 'sentinel.pid')} ]; do /bin/sleep 0.05; done; kill -TERM $(cat ${join(dir, 'sentinel.pid')}); while kill -0 $(cat ${join(dir, 'sentinel.pid')}) 2>/dev/null; do /bin/sleep 0.05; done`
        );
        const run = spawn('sh', [CLEANUP, '4242'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        run.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
        });
        const code = await new Promise((resolve) => run.on('exit', resolve));
        expect(code).toBe(0);
        await killed;
        expect(stdout).toMatch(new RegExp(`cleanup: kill -KILL ${stubborn.pid}$`, 'm'));
        // Exactly one poll ran: once the deadline was gone the script went straight to the KILL, however many
        // polls the budget would have allowed.
        expect(readFileSync(join(dir, 'sleeps'), 'utf8').trim().split('\n')).toHaveLength(1);
        expect(sentinel.alive(), 'a stray deadline sleep').toBe(false);
    }, 30_000);

    it.skipIf(!existsSync('/proc/self'))(
        'finds a process by its working directory through /proc on a host without lsof',
        async () => {
            const dir = scratch();
            const worktree = join(dir, 'repo-fix-4242');
            mkdirSync(worktree);
            const { env } = fakes(dir, worktree, '4242');
            // A PATH of the tools the script needs, lsof left out: a slim image ships none.
            const tools = join(dir, 'tools');
            mkdirSync(tools);
            for (const tool of ['awk', 'dirname', 'grep', 'ps', 'readlink', 'sed', 'sleep', 'sort', 'tr']) {
                const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
                symlinkSync(found, join(tools, tool));
            }
            const inside = spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { cwd: worktree, stdio: 'ignore' });
            children.push(inside);
            const killed = new Promise((resolve) => inside.on('exit', resolve));
            await spawned(inside);

            // Only the kill is asserted: the stripped PATH fails the cluster teardown, not under test here.
            const run = spawnSync('/bin/sh', [CLEANUP, '4242'], {
                cwd: dir,
                env: { ...env, PATH: `${join(dir, 'bin')}:${tools}` },
                encoding: 'utf8',
            });
            expect(run.stdout).toMatch(new RegExp(`kill -TERM( \\d+)* ${inside.pid}( |$)`, 'm'));
            await killed;
        },
        30_000
    );
});

describe('test-first per input class', () => {
    it('test each input class first, and prove a fixed blocker red', () => {
        const read = (f: string) => readFileSync(f, 'utf8');
        expect(read(join(agents, 'implementer.md'))).toContain('one failing test per class that applies');
        expect(read(join(skill, 'practice.md'))).toContain('**One failing test per input class.**');
        expect(read(join(skill, 'SKILL.md'))).toContain('**One failing test per input class.**');
        expect(read(join(skill, 'SKILL.md'))).toContain(
            '**A fixed blocker lands with a test that fails before the fix.**'
        );
        expect(codex()).toContain('does the fixture reach the case');
        expect(codex()).toContain('**A fixed blocker lands with a test that fails before the fix.**');
        expect(read(join(agents, 'reviewer.md'))).toContain('can each control assertion fail');
    });
});
