import { spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gateGithubScript } from '../src/container-scripts.js';

/*
 * The gate's GitHub helper (`scripts/gate-github.sh`), run for real against a scratch mailbox with the
 * test playing the supervisor: it writes `answers/<pid>` for each `asks/<pid>` the helper makes.
 */
const dirs: string[] = [];
const timers: NodeJS.Timeout[] = [];
afterEach(() => {
    for (const timer of timers.splice(0)) clearInterval(timer);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PAIR_TOKEN = `gwt_${'F'.repeat(43)}`;
const PAIR_URL = 'http://gateway.test:8081';
const NODE_DIR = dirname(process.execPath);

function rig() {
    const dir = mkdtempSync(join(tmpdir(), 'gate-github-'));
    dirs.push(dir);
    const run = join(dir, 'run');
    const bin = join(dir, 'bin');
    const real = join(dir, 'real');
    for (const path of [join(run, 'asks'), join(run, 'answers'), bin, real]) mkdirSync(path, { recursive: true });
    writeFileSync(join(bin, 'gh'), gateGithubScript);
    chmodSync(join(bin, 'gh'), 0o700);
    const asked: string[] = [];
    /** Plays the supervisor: answers each ask with `reply(n)`, written the way the supervisor writes it. */
    const supervisor = (reply: (n: string) => string | null) => {
        timers.push(
            setInterval(() => {
                for (const n of readdirSync(join(run, 'asks'))) {
                    if (n.startsWith('.') || asked.includes(n)) continue;
                    asked.push(n);
                    const text = reply(n);
                    if (text === null) continue;
                    writeFileSync(join(run, 'answers', `${n}.tmp`), text);
                    renameSync(join(run, 'answers', `${n}.tmp`), join(run, 'answers', n));
                }
            }, 10)
        );
    };
    const fakeGh = (body: string) => {
        writeFileSync(join(real, 'gh'), `#!/bin/sh\n${body}\n`);
        chmodSync(join(real, 'gh'), 0o755);
    };
    /** Stages the supervisor's relay in the request, as `postGateRequest` does. */
    const relay = (body: string) => writeFileSync(join(run, 'gh-relay.cjs'), body);
    return { dir, run, bin, real, asked, supervisor, fakeGh, relay };
}

interface Ran {
    status: number | null;
    stdout: string;
    stderr: string;
    ms: number;
}
const exec = (shell: string, args: string[], env: Record<string, string>, stdin = ''): Promise<Ran> =>
    new Promise((resolve, reject) => {
        const started = Date.now();
        const child = spawn(shell, args, { env: { ...env } });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        child.on('close', (status) => resolve({ status, stdout, stderr, ms: Date.now() - started }));
        // The helper may exit without reading its request (another host, store, erase): the pipe it closed is an
        // outcome under test, not a harness failure. Any other stdin error still fails the case.
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') reject(error);
        });
        child.stdin.end(stdin);
    });

const SHELLS = ['/bin/sh', ...(existsSync('/bin/dash') ? ['/bin/dash'] : [])];

describe('the exec harness', () => {
    it('reports a child that exits without reading its stdin, never an unhandled EPIPE', async () => {
        // Far past a pipe's buffer, so the write is still in flight when the child is gone.
        const ran = await exec('/bin/sh', ['-c', 'exit 0'], { PATH: '/usr/bin:/bin' }, 'x'.repeat(1 << 20));
        expect(ran.status).toBe(0);
    });
});

describe.each(SHELLS)('the gate GitHub helper under %s', (shell) => {
    describe('as the gh shim', () => {
        const shim = (r: ReturnType<typeof rig>, args: string[], extra: Record<string, string> = {}) =>
            exec(shell, [join(r.bin, 'gh'), ...args], {
                PATH: `${r.bin}:${r.real}:${NODE_DIR}:/usr/bin:/bin`,
                FACTORY_GATE_RUN: r.run,
                FACTORY_GATE_ASK_SECONDS: '2',
                ...extra,
            });

        it('runs the real gh through the staged relay with the granted pair, never a token, its argv kept', async () => {
            const r = rig();
            r.supervisor(() => `gateway ${PAIR_TOKEN} ${PAIR_URL}\n`);
            r.fakeGh('echo "the real gh"');
            r.relay(
                "console.log([process.argv[2], ...process.argv.slice(3)].join(' ')); console.log(process.env.FACTORY_GH_GATEWAY_URL); console.log(process.env.FACTORY_GH_GATEWAY_TOKEN); console.log(String(process.env.GH_TOKEN), String(process.env.GITHUB_TOKEN));"
            );
            const ran = await shim(r, ['pr', 'view'], { GITHUB_TOKEN: 'ghs_inherited', GH_TOKEN: 'ghs_inherited_too' });
            expect(ran.status, 'gateway').toBe(0);
            expect(ran.stdout.split('\n')).toEqual([
                `${r.real}/gh pr view`,
                PAIR_URL,
                PAIR_TOKEN,
                'undefined undefined',
                '',
            ]);
            expect(ran.stderr).toBe('');
        });

        it("keeps the relay's exit status", async () => {
            const r = rig();
            r.supervisor(() => `gateway ${PAIR_TOKEN} ${PAIR_URL}\n`);
            r.fakeGh('echo "the real gh"');
            r.relay('process.exit(5);');
            const ran = await shim(r, ['pr', 'view']);
            expect(ran.status, 'gateway').toBe(5);
        });

        it('runs gh with no credential and says so when the gate has no relay or no node', async () => {
            const r = rig();
            r.supervisor(() => `gateway ${PAIR_TOKEN} ${PAIR_URL}\n`);
            r.fakeGh('echo "token=[$GH_TOKEN]"');
            const noRelay = await shim(r, [], { GH_TOKEN: '' });
            expect(noRelay.stdout, 'gateway').toBe('token=[]\n');
            expect(noRelay.stderr.trim().split('\n')).toHaveLength(1);
            expect(noRelay.stderr).toContain('no relay');
            r.relay('process.exit(5);');
            const noNode = await shim(r, [], { PATH: `${r.bin}:${r.real}` });
            expect(noNode.stdout).toBe('token=[]\n');
            expect(noNode.stderr.trim().split('\n')).toHaveLength(1);
            expect(noNode.stderr).toContain('no node');
        });

        it('skips its own directory on PATH to find the real gh, so it never recurses into itself', async () => {
            const r = rig();
            r.supervisor(() => `gateway ${PAIR_TOKEN} ${PAIR_URL}\n`);
            r.fakeGh('echo "the real gh"');
            const ran = await shim(r, []);
            expect(ran.stdout).toBe('the real gh\n');
            expect(r.asked).toHaveLength(1);
        });

        it('runs gh with no token from it, and says so on stderr, when the ask fails', async () => {
            const r = rig();
            r.supervisor(() => 'none refused\n');
            r.fakeGh('echo "token=[$GH_TOKEN]"');
            const ran = await shim(r, []);
            expect(ran.stdout).toBe('token=[]\n');
            expect(ran.stderr.trim().split('\n')).toHaveLength(1);
            expect(ran.stderr).toContain('refused');
        });

        it('keeps waiting through a garbled answer for a good one, then runs gh with it', async () => {
            const r = rig();
            r.supervisor((n) => {
                setTimeout(() => {
                    writeFileSync(join(r.run, 'answers', `${n}.tmp`), `gateway ${PAIR_TOKEN} ${PAIR_URL}\n`);
                    renameSync(join(r.run, 'answers', `${n}.tmp`), join(r.run, 'answers', n));
                }, 400);
                return 'garbage\n';
            });
            r.relay('console.log(process.env.FACTORY_GH_GATEWAY_TOKEN);');
            r.fakeGh('echo "token=[$GH_TOKEN]"');
            const ran = await shim(r, [], { FACTORY_GATE_ASK_SECONDS: '5' });
            expect(ran.stdout).toBe(`${PAIR_TOKEN}\n`);
            expect(ran.stderr).toBe('');
        });

        it('gives up on an ask nobody answers within its wall-clock bound, running gh with no token', async () => {
            const r = rig();
            r.supervisor(() => null);
            r.fakeGh('echo "token=[$GH_TOKEN]"');
            const ran = await shim(r, [], { FACTORY_GATE_ASK_SECONDS: '1' });
            expect(ran.stdout).toBe('token=[]\n');
            expect(ran.stderr.trim().split('\n')).toHaveLength(1);
            expect(ran.stderr).toContain('unanswered');
            expect(ran.stderr).not.toContain('ghs_');
            expect(ran.ms).toBeGreaterThanOrEqual(900);
            expect(ran.ms).toBeLessThan(5_000);
        });

        it('consumes the answer and leaves no staging file in the mailbox', async () => {
            const r = rig();
            r.supervisor(() => `gateway ${PAIR_TOKEN} ${PAIR_URL}\n`);
            r.fakeGh('echo "token=[$GH_TOKEN]"');
            await shim(r, []);
            expect(readdirSync(join(r.run, 'answers'))).toEqual([]);
            expect(readdirSync(join(r.run, 'asks')).filter((name) => name.startsWith('.'))).toEqual([]);
        });

        it('answers 127 when the image has no gh of its own', async () => {
            const r = rig();
            r.supervisor(() => `gateway ${PAIR_TOKEN} ${PAIR_URL}\n`);
            // No system dirs on PATH: a CI host may ship its own gh in /usr/bin.
            const ran = await shim(r, [], { PATH: `${r.bin}:${r.real}` });
            expect(ran.status).toBe(127);
            expect(ran.stderr).toContain('gh: not found');
        });
    });
});

describe('the gate GitHub helper’s script', () => {
    it('parses as POSIX sh and uses no bashism', () => {
        expect(spawnSync('sh', ['-n'], { input: gateGithubScript }).status).toBe(0);
        for (const bashism of ['[[', 'function ', 'local ', "$'", 'source ', '==', '<<<', 'declare ', '${!']) {
            expect(gateGithubScript, bashism).not.toContain(bashism);
        }
    });

    it('has no git credential mode: git belongs to the gateway', () => {
        const source = readFileSync(new URL('../src/scripts/gate-github.sh', import.meta.url), 'utf8');
        for (const word of ['FACTORY_GATE_MODE', 'x-access-token', 'credential'])
            expect(source, word).not.toContain(word);
    });

    it('runs its own tools by absolute path, so the gate command’s PATH can never reach them', () => {
        const code = gateGithubScript
            .split('\n')
            .filter((line) => !/^\s*#/.test(line))
            .join('\n');
        for (const tool of ['mv', 'cat', 'rm', 'sleep', 'mkdir', 'date']) {
            expect(code, tool).not.toMatch(new RegExp(`(^|[\\s;|&(])${tool}\\s`, 'm'));
        }
        expect(existsSync(join(tmpdir()))).toBe(true);
        expect(readFileSync(new URL('../src/scripts/gate-github.sh', import.meta.url), 'utf8')).toBe(gateGithubScript);
    });
});
