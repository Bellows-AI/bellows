import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REPO_ROOT as ROOT, readRepoFile as read } from './fixtures/repo-files.js';

/*
 * What an agent is told when a write is refused by a read-only mount: a bare "read-only" makes it stop writing everywhere
 * or refuse the work, and OpenCode gives no reason at all. Pins the text, when it is given, and how both CLIs get it.
 */
const SCRIPT = join(ROOT, 'docker/executor-common/read-only-note.cjs');
type Access = { access: (path: string) => string; mounts?: () => string[]; cwd?: string };
const notes = createRequire(import.meta.url)(SCRIPT) as {
    noteForFailure: (input: object, deps?: Access) => string | null;
    noteForFiles: (args: object, deps?: Access) => string | null;
    noteForShell: (output: string, deps?: Access) => string | null;
};

/** /source and a protected checkout are read-only mounts, /task is writable; the parents refuse for another reason. */
const access = (path: string): string => {
    if (['/source/note.txt', '/source', '/factory/checkout/repo'].includes(path)) return 'EROFS';
    if (path.startsWith('/source/') || path.startsWith('/factory/checkout/repo/')) return 'ENOENT';
    if (path === '/task') return 'ok';
    return path.startsWith('/task/') ? 'ENOENT' : 'EACCES';
};

const mounts = () => ['/factory/checkout/repo', '/source', '/task', '/'];

describe('the note on a refused write', () => {
    it.each([
        ['a file that exists', { file_path: '/source/note.txt' }],
        ['a new file in a new folder', { filePath: '/source/a/b.txt' }],
        ['a patch', { patchText: '*** Begin Patch\n*** Add File: /source/a.txt\n+x\n*** End Patch' }],
        ['a notebook', { notebook_path: '/source/a.ipynb' }],
    ])('names the folder, says it is that folder alone, where to write and to go on: %s', (_, args) => {
        const note = notes.noteForFiles(args, { access, mounts });
        expect(note).toMatch(
            /^Not written: \/source\/\S+ is on a read-only file system\. \/source is mounted read-only/
        );
        expect(note).toContain('about /source only, not about your whole run');
        expect(note).toContain('You can create and edit files in /task');
        expect(note).toContain('Do not stop or refuse the task');
        expect(note).toContain('in your final message as a diff');
    });

    it('resolves a relative path in the working directory', () => {
        expect(notes.noteForFiles({ filePath: 'x.txt' }, { access, mounts, cwd: '/factory/checkout/repo' })).toContain(
            '/factory/checkout/repo is mounted read-only'
        );
    });

    it.each([
        ['a writable folder', { file_path: '/task/a.txt' }],
        ['a folder refused for another reason', { file_path: '/etc/a.txt' }],
        ['a tool with no file', { command: 'ls' }],
    ])('is not given for %s', (_, args) => {
        expect(notes.noteForFiles(args, { access, mounts })).toBeNull();
    });

    it('promises no writable folder when there is none', () => {
        const note = notes.noteForFiles(
            { file_path: '/source/a' },
            { access: (p) => (p === '/task' ? 'EROFS' : access(p)) }
        );
        expect(note).toContain('about /source only');
        expect(note).not.toContain('You can create');
    });

    it('names the mount, not the subfolder, when the folders above answer with another refusal', () => {
        const reviewer = (path: string): string => {
            if (path === '/task/web/src/a.ts' || path === '/source') return 'ENOENT';
            return path === '/task/web/src' ? 'EROFS' : 'EACCES';
        };
        const note = notes.noteForFiles({ file_path: '/task/web/src/a.ts' }, { access: reviewer, mounts });
        expect(note).toContain('about /task only');
    });

    it('offers /task only in a run that has /source: OpenCode refuses it to the file tools of any other', () => {
        const plain = (path: string): string => (path === '/repo' ? 'EROFS' : path === '/source' ? 'ENOENT' : 'ok');
        const note = notes.noteForFiles({ file_path: '/repo' }, { access: plain, mounts: () => ['/repo', '/'] });
        expect(note).toContain('about /repo only');
        expect(note).not.toContain('files in /task');
        expect(note).toContain(`files in ${tmpdir()}`);
    });

    it('is conditional for a shell command, whose output may only mention the refusal', () => {
        const at = { access, mounts, cwd: '/task' };
        const note = notes.noteForShell('touch: /source/a: Read-only file system', at);
        expect(note).toMatch(/^If this command tried to write in \/source: that was refused/);
        expect(note).toContain('not about your whole run');
        expect(note).toContain('If it only printed that text, ignore this note.');
        expect(notes.noteForShell('Permission denied', at)).toBeNull();
        expect(notes.noteForShell('EROFS', { ...at, cwd: '/factory/checkout/repo' })).toContain(
            '/source and /factory/checkout/repo are mounted read-only'
        );
    });

    it('is not given for a shell command in a run with no read-only folder, whatever it printed', () => {
        const at = { access: (path: string) => (path === '/source' ? 'ENOENT' : 'ok'), mounts, cwd: '/task/web' };
        const printed = 'src/a.ts: // refuses with EROFS';
        expect(notes.noteForShell(printed, at)).toBeNull();
        const failed = { tool_name: 'Bash', tool_input: { command: 'npm test' }, error: `Exit code 1\n${printed}` };
        expect(notes.noteForFailure(failed, at)).toBeNull();
    });
});

describe('Claude Code', () => {
    const run = (input: string) => spawnSync('node', [SCRIPT], { input, encoding: 'utf8' });

    it('gets the note beside the error, from the failure hook', () => {
        // A mount cannot be made read-only here, so a preloaded module answers for the file system.
        const preload = join(mkdtempSync(join(tmpdir(), 'note-')), 'erofs.cjs');
        writeFileSync(
            preload,
            `require('node:fs').accessSync = (p) => { if (String(p).startsWith('/source')) throw Object.assign(new Error('x'), { code: 'EROFS' }); };`
        );
        const input = {
            tool_name: 'Write',
            tool_input: { file_path: '/source/a' },
            error: 'EROFS: read-only file system',
        };
        const { stdout, status } = spawnSync('node', ['--require', preload, SCRIPT], {
            input: JSON.stringify(input),
            encoding: 'utf8',
        });
        const { hookSpecificOutput: out } = JSON.parse(stdout);
        expect(status).toBe(0);
        expect(out.hookEventName).toBe('PostToolUseFailure');
        expect(out.additionalContext).toContain('not about your whole run');
    });

    it.each(['', 'not json', '{}'])('gets nothing, and no failure, for the input %j', (input) => {
        expect(run(input)).toMatchObject({ status: 0, stdout: '' });
    });

    it('has the hook registered, and both images ship the script', () => {
        const { hooks } = JSON.parse(read('docker/claude-executor/claude-home/settings.json'));
        expect(hooks.PostToolUseFailure).toEqual([
            { hooks: [{ type: 'command', command: 'node /usr/local/bin/read-only-note.cjs', timeout: 10 }] },
        ]);
        for (const file of ['docker/claude-executor/Dockerfile', 'docker/opencode-executor/Dockerfile']) {
            expect(read(file)).toContain('COPY --from=common read-only-note.cjs /usr/local/bin/read-only-note.cjs');
        }
    });
});

describe('OpenCode', () => {
    afterEach(() => vi.unstubAllEnvs());
    const plugin = async (script = SCRIPT) => {
        vi.stubEnv('FACTORY_READ_ONLY_NOTE', script);
        vi.stubEnv('FACTORY_STOP_MARKER', join(mkdtempSync(join(tmpdir(), 'note-')), 'none'));
        const url = pathToFileURL(join(ROOT, 'docker/opencode-executor/stop-plugin/index.js')).href;
        const { FactoryStopPlugin } = await import(url);
        return FactoryStopPlugin({ client: {} });
    };

    it('gets the note as the error of a file tool, before it runs', async () => {
        const fake = join(mkdtempSync(join(tmpdir(), 'note-')), 'note.cjs');
        writeFileSync(fake, `exports.noteForFiles = (args) => (args.filePath === '/source/a' ? 'the note' : null);`);
        const hooks = await plugin(fake);
        await expect(
            hooks['tool.execute.before']({ tool: 'write' }, { args: { filePath: '/source/a' } })
        ).rejects.toThrow('the note');
        await expect(
            hooks['tool.execute.before']({ tool: 'write' }, { args: { filePath: '/task/a' } })
        ).resolves.toBeUndefined();
        await expect(
            hooks['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/source/a' } })
        ).resolves.toBeUndefined();
    });

    it('gets the note after the output of a shell command, and only when there is one', async () => {
        const fake = join(mkdtempSync(join(tmpdir(), 'note-')), 'note.cjs');
        writeFileSync(fake, `exports.noteForShell = (o) => (o === 'refused' ? 'the note' : null);`);
        const hooks = await plugin(fake);
        const outputOf = async (tool: string, text: string) => {
            const output = { output: text };
            await hooks['tool.execute.after']({ tool }, output);
            return output.output;
        };
        expect(await outputOf('bash', 'refused')).toBe('refused\n\nthe note');
        expect(await outputOf('bash', 'done')).toBe('done');
        expect(await outputOf('read', 'refused')).toBe('refused');
    });

    it('runs on without the script', async () => {
        const said = vi.spyOn(console, 'error').mockImplementation(() => {});
        const hooks = await plugin('/nowhere/note.cjs');
        await expect(hooks['tool.execute.before']({ tool: 'write' }, { args: {} })).resolves.toBeUndefined();
        expect(said).toHaveBeenCalledOnce();
        said.mockRestore();
    });
});
