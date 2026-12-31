#!/usr/bin/env node
'use strict';
// What an agent is told when a write lands on a read-only mount (a subtask's /source, a protected checkout). The CLI's own
// text is either a bare EROFS or, in OpenCode, no reason at all, and an agent takes a bare "read-only" for its whole run:
// it stops writing everywhere, or refuses the work. So the text names the folder, says that it is that folder alone, where
// writing works, and what to do with the change.
//
// Used by OpenCode's plugin (stop-plugin/index.js) and, run as a program, as Claude Code's PostToolUseFailure hook. The
// mounts are the control; this only explains them. It fails open: no note, and the tool's own error stands.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const READ_ONLY_TEXT = /EROFS|read-only file system/i;
const SCRATCH = '/task';
const SOURCE = '/source';

const accessCode = (target) => {
    try {
        fs.accessSync(target, fs.constants.W_OK);
        return 'ok';
    } catch (e) {
        return e.code;
    }
};

/** The mount points of this container, longest first; empty when they cannot be read. */
const mountPoints = () => {
    try {
        return fs
            .readFileSync('/proc/self/mountinfo', 'utf8')
            .split('\n')
            .map((line) => line.split(' ')[4])
            .filter(Boolean)
            .sort((a, b) => b.length - a.length);
    } catch {
        return [];
    }
};

/** The folder whose read-only mount refuses a write of `file`, or null when none is known to. */
function readOnlyRoot(file, { access = accessCode, mounts = mountPoints } = {}) {
    let dir = file;
    while (access(dir) === 'ENOENT' && path.dirname(dir) !== dir) dir = path.dirname(dir);
    if (access(dir) !== 'EROFS') return null;
    return mounts().find((mount) => mount !== '/' && (dir === mount || dir.startsWith(`${mount}/`))) ?? dir;
}

/** What to do about it, the same for a file tool and a shell command. */
const advice = (folder, access) => {
    // OpenCode's file tools may write to /task only in a run with /source; every run may write to the temporary directory.
    const scratch = access(SOURCE) === 'ENOENT' ? [] : [SCRATCH];
    const writable = [...scratch, os.tmpdir()].find((dir) => access(dir) === 'ok');
    return [
        `This is about ${folder} only, not about your whole run, and it will not change: do not retry it, chmod it or try another tool.`,
        ...(writable
            ? [`You can create and edit files in ${writable}: copy what you need there, then make the change, build and test on the copy.`]
            : []),
        `Do not stop or refuse the task because of this. If the change is meant for the files in ${folder}, give it in your final message as a diff, so that whoever reads your result can apply it.`,
    ].join(' ');
};

/**
 * The note for a shell command's output, or null. The text of the refusal alone proves nothing: a search or a log prints it
 * too. So there is a note only in a run that has a read-only folder, and it says under which condition it applies.
 */
function noteForShell(output, { cwd = process.cwd(), access = accessCode, mounts = mountPoints } = {}) {
    if (!READ_ONLY_TEXT.test(String(output ?? ''))) return null;
    const folders = [...new Set([SOURCE, cwd].map((dir) => readOnlyRoot(dir, { access, mounts })).filter(Boolean))];
    if (folders.length === 0) return null;
    const folder = folders.join(' and ');
    return `If this command tried to write in ${folder}: that was refused, because ${folder} ${folders.length > 1 ? 'are' : 'is'} mounted read-only in this run. ${advice(folder, access)} If it only printed that text, ignore this note.`;
}

/** The files a write tool of either CLI names: `file_path`, `filePath`, `notebook_path`, or the headers of a patch. */
function filesOf(args) {
    const named = [args?.file_path, args?.filePath, args?.notebook_path].filter((file) => typeof file === 'string');
    const patch = typeof args?.patchText === 'string' ? args.patchText : '';
    return [...named, ...[...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim())];
}

/** The note for a write tool's arguments, or null when none of its files is on a read-only mount. */
function noteForFiles(args, { cwd = process.cwd(), access = accessCode, mounts = mountPoints } = {}) {
    for (const name of filesOf(args)) {
        const file = path.resolve(cwd, name);
        const root = readOnlyRoot(file, { access, mounts });
        if (root !== null) {
            return `Not written: ${file} is on a read-only file system. ${root} is mounted read-only in this run. ${advice(root, access)}`;
        }
    }
    return null;
}

/** The note for a tool that failed, from the hook's input: only when its error is the file system's refusal. */
function noteForFailure({ tool_name: tool, tool_input: args, error, cwd } = {}, deps = {}) {
    const where = { ...deps, ...(cwd ? { cwd } : {}) };
    if (tool === 'Bash') return noteForShell(error, where);
    return READ_ONLY_TEXT.test(String(error ?? '')) ? noteForFiles(args, where) : null;
}

module.exports = { noteForFailure, noteForFiles, noteForShell };

if (require.main === module) {
    try {
        const note = noteForFailure(JSON.parse(fs.readFileSync(0, 'utf8')));
        if (note !== null) {
            process.stdout.write(
                `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: note } })}\n`
            );
        }
    } catch {
        // No note: the tool's own error is what the agent has.
    }
}
