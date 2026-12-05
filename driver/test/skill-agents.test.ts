import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * The baked factory-fix agents follow the skill's visibility on the claude executor: linked into
 * the CLI's agents directory while the skill is offered, removed on every start and re-made unless
 * it is hidden. Only a link into the source dir is ours; a regular file or a foreign link stays.
 */
const SCRIPT = join(import.meta.dirname, '..', '..', 'docker', 'executor-common', 'skill-agents.cjs');
const REFUSED = 78;
const AGENT_FILES = ['fix-planner.md', 'implementer.md', 'reviewer.md'];

let root: string;
let src: string;
let agents: string;

const run = (hidden: string) => {
    const child = spawnSync('node', [SCRIPT, src, agents, hidden], { encoding: 'utf8' });
    return { status: child.status, stdout: child.stdout, stderr: child.stderr };
};

const bakeSource = () => {
    for (const name of AGENT_FILES) writeFileSync(join(src, name), `${name}\n`);
};

const target = (name: string) => readlinkSync(join(agents, name));

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'skill-agents-')));
    src = join(root, 'src');
    agents = join(root, 'agents');
    mkdirSync(src);
    mkdirSync(agents);
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe('skill-agents', () => {
    it('links every agent of a visible factory-fix', () => {
        bakeSource();
        const got = run('');
        expect(got.status).toBe(0);
        for (const name of AGENT_FILES) {
            expect(lstatSync(join(agents, name)).isSymbolicLink()).toBe(true);
            expect(target(name)).toBe(join(src, name));
        }
    });

    it('hiding factory-fix removes only its own links', () => {
        bakeSource();
        expect(run('').status).toBe(0); // the state after R1.S1: the three links exist
        writeFileSync(join(agents, 'mine.md'), 'the thread wrote this\n');
        symlinkSync('/elsewhere/x', join(agents, 'other.md'));
        const got = run('factory-jira,factory-fix');
        expect(got.status).toBe(0);
        for (const name of AGENT_FILES) expect(existsSync(join(agents, name))).toBe(false);
        expect(readFileSync(join(agents, 'mine.md'), 'utf8')).toBe('the thread wrote this\n');
        expect(lstatSync(join(agents, 'other.md')).isSymbolicLink()).toBe(true);
        expect(target('other.md')).toBe('/elsewhere/x');
    });

    it('keeps a same-name agent the thread wrote', () => {
        bakeSource();
        writeFileSync(join(agents, 'reviewer.md'), 'the thread wrote this\n');
        const got = run('');
        expect(got.status).toBe(0);
        expect(readFileSync(join(agents, 'reviewer.md'), 'utf8')).toBe('the thread wrote this\n');
        for (const name of AGENT_FILES.filter((file) => file !== 'reviewer.md')) {
            expect(lstatSync(join(agents, name)).isSymbolicLink()).toBe(true);
            expect(target(name)).toBe(join(src, name));
        }
    });

    it('refuses an agents path it cannot use', () => {
        rmSync(agents, { recursive: true });
        writeFileSync(agents, 'a regular file\n');
        const got = run('');
        expect(got.status).toBe(REFUSED);
        expect(got.stderr.startsWith('skill-agents: ')).toBe(true);
    });

    it('links nothing when the source dir is absent', () => {
        rmSync(src, { recursive: true, force: true });
        const got = run('');
        expect(got.status).toBe(0);
        expect(readdirSync(agents)).toEqual([]);
    });

    // A thread's agents dir persists across image updates: a link an older layout baked can dangle
    // once its target is gone. The next start replaces a dangling link named like a baked agent;
    // any other dangling link stays.
    it('replaces a dangling link named like a baked agent', () => {
        bakeSource();
        symlinkSync('/usr/local/share/factory-skills/factory-fix/agents/reviewer.md', join(agents, 'reviewer.md'));
        const got = run('');
        expect(got.status).toBe(0);
        expect(lstatSync(join(agents, 'reviewer.md')).isSymbolicLink()).toBe(true);
        expect(target('reviewer.md')).toBe(join(src, 'reviewer.md'));
        expect(readFileSync(join(agents, 'reviewer.md'), 'utf8')).toBe('reviewer.md\n');
    });

    it('keeps a dangling link that is not a baked agent', () => {
        bakeSource();
        symlinkSync('/elsewhere/gone.md', join(agents, 'thread-link.md'));
        const got = run('');
        expect(got.status).toBe(0);
        expect(lstatSync(join(agents, 'thread-link.md')).isSymbolicLink()).toBe(true);
        expect(target('thread-link.md')).toBe('/elsewhere/gone.md');
    });

    // "Dangling" is a confirmed absence of the target: a stat that fails for any other reason is
    // unconfirmed, and an unconfirmed read never licenses a delete.
    it('keeps a link whose target cannot be stat-ed, and refuses the run', () => {
        bakeSource();
        const sealed = join(root, 'sealed');
        mkdirSync(sealed);
        writeFileSync(join(sealed, 'gone.md'), 'unreachable\n');
        chmodSync(sealed, 0o000);
        symlinkSync(join(sealed, 'gone.md'), join(agents, 'reviewer.md'));
        const got = run('');
        expect(got.status).toBe(REFUSED);
        expect(got.stderr).toMatch(/skill-agents: .+: EACCES/);
        expect(lstatSync(join(agents, 'reviewer.md')).isSymbolicLink()).toBe(true);
        expect(target('reviewer.md')).toBe(join(sealed, 'gone.md'));
        chmodSync(sealed, 0o755);
    });
});
