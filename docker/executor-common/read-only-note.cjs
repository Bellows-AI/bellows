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

const accessCode = (target) => {
    try {
        fs.accessSync(target, fs.constants.W_OK);
        return 'ok';
    } catch (e) {
        return e.code;
    }
};

/** The top folder of the read-only mount `file` would be written in, or null when it is not in one (or that is unknown). */
function readOnlyRoot(file, { access = accessCode } = {}) {
    let dir = file;
    while (access(dir) === 'ENOENT' && path.dirname(dir) !== dir) dir = path.dirname(dir);
    if (access(dir) !== 'EROFS') return null;
    while (path.dirname(dir) !== dir && access(path.dirname(dir)) === 'EROFS') dir = path.dirname(dir);
    return dir;
}

/** The note; `file` and `root` are absent for a shell command, whose text says only that some write was refused. */
function readOnlyNote({ file, root } = {}, { access = accessCode } = {}) {
    const writable = [SCRATCH, os.tmpdir()].find((dir) => access(dir) === 'ok');
    const folder = root ?? 'that folder';
    return [
        file
            ? `Not written: ${file} is on a read-only file system. ${folder} is mounted read-only in this run.`
            : 'A write in this command was refused: its target is in a folder that is mounted read-only in this run.',
        `This is about ${folder} only, not about your whole run, and it will not change: do not retry it, chmod it or try another tool.`,
        ...(writable
            ? [`You can create and edit files in ${writable}: copy what you need there, then make the change, build and test on the copy.`]
            : []),
        `Do not stop or refuse the task because of this. If the change is meant for the files in ${folder}, give it in your final message as a diff, so that whoever reads your result can apply it.`,
    ].join(' ');
}

/** The files a write tool of either CLI names: `file_path`, `filePath`, `notebook_path`, or the headers of a patch. */
function filesOf(args) {
    const named = [args?.file_path, args?.filePath, args?.notebook_path].filter((file) => typeof file === 'string');
    const patch = typeof args?.patchText === 'string' ? args.patchText : '';
    return [...named, ...[...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim())];
}

/** The note for a write tool's arguments, or null when none of its files is on a read-only mount. */
function noteForFiles(args, { cwd = process.cwd(), access = accessCode } = {}) {
    for (const name of filesOf(args)) {
        const file = path.resolve(cwd, name);
        const root = readOnlyRoot(file, { access });
        if (root !== null) return readOnlyNote({ file, root }, { access });
    }
    return null;
}

/** The note for a tool that failed, from the hook's input: only when its error is the file system's refusal. */
function noteForFailure({ tool_input: args, error, cwd } = {}, deps = {}) {
    if (!READ_ONLY_TEXT.test(String(error ?? ''))) return null;
    return noteForFiles(args, { ...deps, ...(cwd ? { cwd } : {}) }) ?? readOnlyNote({}, deps);
}

module.exports = { READ_ONLY_TEXT, noteForFailure, noteForFiles, readOnlyNote, readOnlyRoot };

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
