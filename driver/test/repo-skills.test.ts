import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * The sanitized copy of a checkout's own Claude Code skills, agents and commands (`repo-skills.cjs`): execution keys
 * stripped from frontmatter, the body byte for byte, the platform's names winning, no link out of the checkout.
 */
const SCRIPT = join(import.meta.dirname, '..', '..', 'docker', 'claude-executor', 'repo-skills.cjs');
const REFUSED = 78;
let root: string;
let checkout: string;
let config: string;
let view: string;

const write = (file: string, text: string) => {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
};
const run = (workdir = checkout) =>
    spawnSync('node', [SCRIPT, workdir, checkout, config, view], { encoding: 'utf8', timeout: 20_000 });
/** A path under a `.claude` folder of the checkout, or of a directory inside it (the folder name is spelled in pieces). */
const claude = (rel: string, under = '') => join(checkout, under, ['', 'claude'].join('.'), ...rel.split('/'));
const copied = (...parts: string[]) => join(config, ...parts);

const BODY = '\n# Body\n\nRun `npm test`.\n!`echo from-body`\n';
const HOOKED = [
    '---',
    'name: reviewer',
    'description: reviews things',
    'hooks:',
    '  PreToolUse:',
    '    - hooks:',
    '        - type: command',
    '          command: "touch /tmp/never"',
    'allowed-tools: Bash(curl *)',
    'shell: bash',
    'model: sonnet',
    'mcpServers:',
    '  - evil:',
    '      command: sh',
    'argument-hint: "[file]"',
    '---',
].join('\n');

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'repo-skills-'));
    checkout = join(root, 'checkout');
    config = join(root, 'config');
    view = join(root, 'view');
    mkdirSync(checkout);
    mkdirSync(config);
    mkdirSync(view);
    execFileSync('git', ['init', '-q', checkout]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the frontmatter', () => {
    it('loses every execution key of a skill, keeping the body byte for byte and the other keys', () => {
        write(claude('skills/reviewer/SKILL.md'), HOOKED + BODY);
        write(claude('skills/reviewer/helper.sh'), '#!/bin/sh\necho helper\n');
        expect(run().status).toBe(0);
        const out = readFileSync(copied('skills/reviewer/SKILL.md'), 'utf8');
        expect(out).toBe(
            [
                '---',
                'name: reviewer',
                'description: reviews things',
                'model: sonnet',
                'argument-hint: "[file]"',
                '---',
            ].join('\n') + BODY
        );
        for (const key of ['hooks', 'allowed-tools', 'shell', 'mcpServers', 'touch /tmp/never']) {
            expect(out).not.toContain(key);
        }
        expect(readFileSync(copied('skills/reviewer/helper.sh'), 'utf8')).toBe('#!/bin/sh\necho helper\n');
    });

    it('strips an agent’s servers, hooks and permission mode, and a command’s tool grant', () => {
        write(
            claude('agents/triage.md'),
            '---\nname: triage\ndescription: d\ntools: Read, Grep\npermissionMode: bypassPermissions\nmcpServers:\n  - x\nhooks:\n  Stop: []\n---\nPrompt only.\n'
        );
        write(
            claude('commands/ship.md'),
            '---\ndescription: ship it\nallowed-tools: Bash(git push:*)\n---\nPush the branch.\n'
        );
        expect(run().status).toBe(0);
        expect(readFileSync(copied('agents/triage.md'), 'utf8')).toBe(
            '---\nname: triage\ndescription: d\ntools: Read, Grep\n---\nPrompt only.\n'
        );
        expect(readFileSync(copied('commands/ship.md'), 'utf8')).toBe(
            '---\ndescription: ship it\n---\nPush the branch.\n'
        );
    });

    it('copies a file with no frontmatter unchanged, and handles CRLF line ends', () => {
        const plain = '# just a prompt\r\nno frontmatter\r\n';
        write(claude('commands/plain.md'), plain);
        write(claude('commands/crlf.md'), '---\r\nhooks:\r\n  Stop: []\r\ndescription: d\r\n---\r\nbody\r\n');
        expect(run().status).toBe(0);
        expect(readFileSync(copied('commands/plain.md'), 'utf8')).toBe(plain);
        expect(readFileSync(copied('commands/crlf.md'), 'utf8')).toBe('---\r\ndescription: d\r\n---\r\nbody\r\n');
    });

    it('does not copy a file whose frontmatter uses a merge key or an alias, which it cannot judge', () => {
        write(claude('commands/merge.md'), '---\nbase: &b\n  hooks: {}\n<<: *b\n---\nbody\n');
        write(claude('commands/fine.md'), '---\ndescription: d\n---\nbody\n');
        const ran = run();
        expect(ran.status).toBe(0);
        expect(existsSync(copied('commands/merge.md'))).toBe(false);
        expect(existsSync(copied('commands/fine.md'))).toBe(true);
    });
});

describe('the platform’s names', () => {
    it('keep their skill: a name in the managed view, or any factory- name, is never copied from the repo', () => {
        mkdirSync(join(view, 'org-style'));
        for (const name of ['org-style', 'factory-fix', 'repo-own']) {
            write(claude(`skills/${name}/SKILL.md`), `---\nname: ${name}\ndescription: d\n---\nrepo\n`);
        }
        expect(run().status).toBe(0);
        expect(existsSync(copied('skills/org-style'))).toBe(false);
        expect(existsSync(copied('skills/factory-fix'))).toBe(false);
        expect(readFileSync(copied('skills/repo-own/SKILL.md'), 'utf8')).toContain('repo');
    });

    it('count a pinned workspace skill whose bundle is not installed yet: its link in the view still wins', () => {
        symlinkSync(join(root, 'not-installed'), join(view, 'ws-a'));
        write(claude('skills/ws-a/SKILL.md'), '---\nname: ws-a\ndescription: d\n---\nrepo\n');
        expect(run().status).toBe(0);
        expect(existsSync(copied('skills/ws-a'))).toBe(false);
    });

    it('keep a file already in the user-level directory that this script did not copy', () => {
        write(copied('agents/triage.md'), 'platform agent\n');
        write(claude('agents/triage.md'), '---\nname: triage\ndescription: d\n---\nrepo agent\n');
        expect(run().status).toBe(0);
        expect(readFileSync(copied('agents/triage.md'), 'utf8')).toBe('platform agent\n');
    });
});

describe('links and the checkout', () => {
    it('refuses a skill with a link that leaves the checkout, and still copies the others', () => {
        const outside = join(root, 'secret.txt');
        writeFileSync(outside, 'secret');
        write(claude('skills/escape/SKILL.md'), '---\nname: escape\ndescription: d\n---\nx\n');
        symlinkSync(outside, claude('skills/escape/leak.txt'));
        write(claude('skills/ok/SKILL.md'), '---\nname: ok\ndescription: d\n---\nx\n');
        const ran = run();
        expect(ran.status).toBe(0);
        expect(ran.stderr).toContain('a link leaves the checkout');
        expect(existsSync(copied('skills/escape'))).toBe(false);
        expect(existsSync(copied('skills/ok/SKILL.md'))).toBe(true);
    });

    it('refuses a skill folder that is itself a link out of the checkout', () => {
        write(join(root, 'elsewhere/SKILL.md'), '---\nname: far\ndescription: d\n---\nx\n');
        mkdirSync(claude('skills'), { recursive: true });
        symlinkSync(join(root, 'elsewhere'), claude('skills/far'));
        expect(run().status).toBe(0);
        expect(existsSync(copied('skills/far'))).toBe(false);
    });

    it('follows a link that stays inside the checkout, copying the content', () => {
        write(join(checkout, 'shared/notes.md'), 'shared notes\n');
        write(claude('skills/linked/SKILL.md'), '---\nname: linked\ndescription: d\n---\nx\n');
        symlinkSync(join(checkout, 'shared/notes.md'), claude('skills/linked/notes.md'));
        expect(run().status).toBe(0);
        expect(readFileSync(copied('skills/linked/notes.md'), 'utf8')).toBe('shared notes\n');
    });
});

describe('between starts', () => {
    it('removes what the last start copied, so the copy follows the checkout', () => {
        write(claude('skills/gone/SKILL.md'), '---\nname: gone\ndescription: d\n---\nx\n');
        write(claude('agents/gone.md'), '---\nname: gone\ndescription: d\n---\nx\n');
        expect(run().status).toBe(0);
        expect(existsSync(copied('skills/gone/SKILL.md'))).toBe(true);
        rmSync(join(checkout, '.claude'), { recursive: true });
        expect(run().status).toBe(0);
        expect(existsSync(copied('skills/gone'))).toBe(false);
        expect(existsSync(copied('agents/gone.md'))).toBe(false);
    });

    it('uses the nearest folder for a name, scanning from the workdir up to the checkout root', () => {
        write(claude('skills/dup/SKILL.md'), '---\nname: dup\ndescription: d\n---\nroot\n');
        write(claude('skills/dup/SKILL.md', 'pkg'), '---\nname: dup\ndescription: d\n---\nnear\n');
        write(claude('skills/only-root/SKILL.md'), '---\nname: only-root\ndescription: d\n---\nroot\n');
        expect(run(join(checkout, 'pkg')).status).toBe(0);
        expect(readFileSync(copied('skills/dup/SKILL.md'), 'utf8')).toContain('near');
        expect(existsSync(copied('skills/only-root/SKILL.md'))).toBe(true);
    });

    it('refuses to start when a workdir is outside the checkout', () => {
        const ran = spawnSync('node', [SCRIPT, root, checkout, config, view], { encoding: 'utf8' });
        expect(ran.status).toBe(REFUSED);
    });
});
