import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * plugins/dev-toolkit/install.sh puts the dt skills in front of harnesses other than Claude Code:
 * ~/.agents/skills (Codex, OpenCode, others) or OpenCode's own skills and agents directories. Each
 * install copies the toolkit to one home with ${CLAUDE_PLUGIN_ROOT} resolved to it and names
 * everything dt-<name>, so no path a skill names may dangle and no Claude-only reference survives.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const PLUGIN = join(ROOT, 'plugins', 'dev-toolkit');
const SKILLS = readdirSync(join(PLUGIN, 'skills'));
const AGENTS = readdirSync(join(PLUGIN, 'agents')).map((file) => file.replace(/\.md$/, ''));

const sandbox = (): string => mkdtempSync(join(tmpdir(), 'dt-install-'));
const install = (home: string, ...args: string[]) =>
    spawnSync('sh', [join(PLUGIN, 'install.sh'), ...args], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: home },
    });
const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? walk(path) : [path];
    });
const read = (path: string): string => readFileSync(path, 'utf8');

describe('dt install.sh', () => {
    it('installs every skill as dt-<name> into ~/.agents/skills by default, with no subagents', () => {
        const home = sandbox();
        const run = install(home);
        expect(run.status, run.stderr).toBe(0);
        const skillsDir = join(home, '.agents', 'skills');
        expect(readdirSync(skillsDir).sort()).toEqual(SKILLS.map((skill) => `dt-${skill}`).sort());
        for (const skill of SKILLS) {
            expect(read(join(skillsDir, `dt-${skill}`, 'SKILL.md')), skill).toMatch(
                new RegExp(`^---\\nname: dt-${skill}\\n`)
            );
        }
        expect(run.stdout).toContain('no subagents');
        expect(existsSync(join(home, '.config', 'opencode'))).toBe(false);
    });

    it('resolves every plugin-root path to an existing file of the installed toolkit', () => {
        const home = sandbox();
        expect(install(home).status).toBe(0);
        const toolkit = join(home, '.local', 'share', 'dt');
        const installed = [...walk(toolkit), ...walk(join(home, '.agents', 'skills'))];
        const dangling: string[] = [];
        for (const file of installed) {
            const text = read(file);
            expect(text, file).not.toContain('CLAUDE_PLUGIN_ROOT');
            expect(text, file).not.toMatch(/dt:[a-z]/);
            for (const match of text.matchAll(new RegExp(`${toolkit}/[A-Za-z0-9._/-]+`, 'g'))) {
                const path = match[0].replace(/[.,/]+$/, '');
                if (!existsSync(path)) dangling.push(`${file}: ${path}`);
            }
        }
        expect(dangling).toEqual([]);
        expect(existsSync(join(toolkit, 'install.sh'))).toBe(false);
    });

    it('keeps the shipped scripts runnable', () => {
        const home = sandbox();
        expect(install(home).status).toBe(0);
        const toolkit = join(home, '.local', 'share', 'dt');
        for (const file of walk(PLUGIN).filter((path) => !path.endsWith('install.sh'))) {
            const copy = join(toolkit, file.slice(PLUGIN.length + 1));
            expect(statSync(copy).mode & 0o777, copy).toBe(statSync(file).mode & 0o777);
        }
    });

    it('installs the agents as OpenCode subagents, the read-only ones denied edit and bash', () => {
        const home = sandbox();
        const run = install(home, '--harness', 'opencode');
        expect(run.status, run.stderr).toBe(0);
        const config = join(home, '.config', 'opencode');
        expect(readdirSync(join(config, 'skills')).sort()).toEqual(SKILLS.map((skill) => `dt-${skill}`).sort());
        for (const agent of AGENTS) {
            const text = read(join(config, 'agents', `dt-${agent}.md`));
            const head = text.split('\n---\n')[0] ?? '';
            expect(head, agent).toMatch(/\ndescription: \S/);
            expect(head, agent).toContain('\nmode: subagent');
            // OpenCode reads `model` as provider/model and `tools` as a map: Claude's values are dropped.
            expect(head, agent).not.toMatch(/\n(model|tools|name):/);
        }
        const reviewer = read(join(config, 'agents', 'dt-reviewer.md'));
        expect(reviewer).toContain('    edit: deny\n    bash: deny\n');
        const implementer = read(join(config, 'agents', 'dt-implementer.md'));
        expect(implementer).toContain('    edit: allow\n    bash: allow\n');
    });

    it('replaces its own earlier install and refuses an entry it did not make', () => {
        const home = sandbox();
        expect(install(home).status).toBe(0);
        expect(install(home).status).toBe(0);

        const foreign = sandbox();
        mkdirSync(join(foreign, '.agents', 'skills', 'dt-fix'), { recursive: true });
        writeFileSync(join(foreign, '.agents', 'skills', 'dt-fix', 'SKILL.md'), 'mine');
        const refused = install(foreign);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain('was not made by install.sh');
        expect(read(join(foreign, '.agents', 'skills', 'dt-fix', 'SKILL.md'))).toBe('mine');
        expect(existsSync(join(foreign, '.local', 'share', 'dt'))).toBe(false);
    });

    it('refuses an unknown harness or argument', () => {
        for (const args of [['--harness', 'vim'], ['--bogus'], ['--harness']]) {
            expect(install(sandbox(), ...args).status, args.join(' ')).toBe(2);
        }
    });
});
