#!/usr/bin/env node
'use strict';
// The checkout's own Claude Code skills, agents and commands, as a sanitized copy in the CLI's user-level directories.
//
//   repo-skills.cjs <workdir> <worktree root, or ''> <config dir> <managed view dir> <repo skills dir>
//
// The CLI starts with `--setting-sources user`, which ignores everything a repository declares as settings, and with that
// every project `.claude/skills`, `agents` and `commands` folder. Those are prompts, and a repository's instructions are
// kept, so this copies them before the CLI starts, minus every frontmatter key
// that is not prompt metadata (an allowlist, not a list of what to remove), and refuses a file whose frontmatter it
// cannot read strictly. The body is copied byte for byte. This file is the image's, run by the entrypoint; nothing the repository holds decides what is
// copied or how. Skills go to <repo skills dir>, rebuilt every start and linked into the managed view: the agent's
// tools run as another uid and read a skill's helper scripts through that path, which the CLI's private config dir would
// close to them; modes are 0755 for a source file that was executable and 0644 otherwise, never writable by others.
// Agents and commands are prompt files only the CLI reads, so they go to <config dir>/{agents,commands}.
//
// A name the platform already offers wins: anything in the managed view (the baked and the pinned org and workspace
// skills), any `factory-` name, and any file already in the user-level directory that this script did not copy. A
// symlink is followed only while it resolves inside the checkout; one that leaves it refuses that skill, agent or
// command (one stderr line, the rest are still copied). What an earlier start copied is removed first, by a manifest, so
// the copy always matches the checkout of this start. An unreadable folder is exit 78, never "no skills".

const fs = require('node:fs');
const path = require('node:path');

const REFUSED = 78;
const MANIFEST = '.factory-repo-copies.json';
const RESERVED_PREFIX = 'factory-';
/**
 * The frontmatter keys Claude Code 2.1.333 reads as prompt metadata only, from the schema its binary carries (skills,
 * agents and commands): who the file is, what it says it is for, the model, and switches for who may invoke it. Every
 * other key is dropped, whatever it holds: hooks, MCP and LSP servers, a shell, tool grants, a permission mode, a forked
 * subagent, an initial prompt, settings, and any key a later version adds. A key is kept only as one plain line or a
 * block scalar, so what is kept cannot hide structure.
 */
const PROMPT_KEYS = new Set([
    'name',
    'description',
    'when_to_use',
    'argument-hint',
    'model',
    'effort',
    'version',
    'disable-model-invocation',
    'user-invocable',
    'color',
    'maxTurns',
    'tools',
    'disallowedTools',
    'disallowed-tools',
]);
const KIND_DIRS = ['agents', 'commands'];
const MAX_ENTRIES = 5000;
/** One file, and everything one start copies. A repository's prompts are small; past these it is not a skill. */
const MAX_FILE = 2 * 1024 * 1024;
const MAX_TOTAL = 32 * 1024 * 1024;

class Refusal extends Error {}
/** Not copied, with the reason: the one item is skipped, the rest are still copied. */
class Skip extends Error {}

const refuse = (why) => {
    throw new Refusal(why);
};
const absent = (e) => e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

const KEY_LINE = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const BLOCK_SCALAR = /^[|>][+-]?$/;
const SINGLE_QUOTED = /^'(?:[^']|'')*'$/;
const DOUBLE_QUOTED = /^"[^"\\]*"$/;
const PLAIN_START = /^[[\]{}&*!|>'"%@`#,]|^[?-](?:\s|$)/;

/** The keys whose text people write as a sentence, where a colon and a space is punctuation. */
const PROSE_KEYS = new Set(['description', 'when_to_use']);

/** Whether `value` is a single-line scalar this reader keeps: plain without YAML syntax, or simply quoted. */
function plainScalar(value) {
    if (value === '' || SINGLE_QUOTED.test(value) || DOUBLE_QUOTED.test(value)) return true;
    return !PLAIN_START.test(value) && !/[\t]/.test(value) && !/: |:$| #/.test(value);
}

/** `value` single-quoted when it is prose refused only for holding `: `, which YAML reads as a mapping; else as it is. */
function quoteProse(name, value) {
    if (!PROSE_KEYS.has(name) || plainScalar(value) || !plainScalar(value.replace(/(?<!:):+ /g, ' '))) return value;
    return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The file with its frontmatter rebuilt from the prompt keys alone, `{ text }`, or `{ skip }` with the reason the file
 * is not copied. The reader is strict, and anything it does not accept skips the whole file: a first line that is not
 * exactly `---`, no closing `---`, a lone carriage return, a line that is not blank, a comment, an indented continuation
 * or a plain `key: value` at column 0 (so no flow mapping, quoted or escaped key, tag, anchor, alias, merge key or second
 * document), a key twice, a kept key whose value is not one plain or quoted scalar line or a block scalar. A prose key
 * whose value holds `: ` and nothing else refused is kept, quoted. A dropped key takes every following indented, blank or
 * `- ` line with it. A file with no frontmatter is copied unchanged; the body after the closing line is never touched.
 */
function sanitize(text) {
    const open = /^---(\r?\n)/.exec(text);
    if (!open) {
        return /^(?:\uFEFF)?\s*---/.test(text) ? { skip: 'a frontmatter marker that does not start the file' } : { text };
    }
    const eol = open[1];
    const lines = [];
    let at = open[0].length;
    let closed = -1;
    while (at < text.length) {
        const end = text.indexOf('\n', at);
        if (end < 0) break;
        const raw = text.slice(at, end);
        const line = eol === '\r\n' ? (raw.endsWith('\r') ? raw.slice(0, -1) : null) : raw;
        if (line === null || line.includes('\r')) return { skip: 'a line ending that is not the file’s own' };
        at = end + 1;
        if (line === '---') {
            closed = at;
            break;
        }
        lines.push(line);
    }
    if (closed < 0) return { skip: 'a frontmatter block that is never closed' };
    const kept = [];
    const seen = new Set();
    for (let i = 0; i < lines.length; ) {
        const line = lines[i];
        i += 1;
        if (line.trim() === '' || line.startsWith('#')) continue;
        const key = KEY_LINE.exec(line);
        if (!key) return { skip: `a frontmatter line this reader does not accept: ${JSON.stringify(line.slice(0, 40))}` };
        const [, name, rest = ''] = key;
        if (seen.has(name)) return { skip: `the key ${name} twice` };
        seen.add(name);
        const value = quoteProse(name, rest.trimEnd());
        const continued = () => {
            const from = i;
            while (i < lines.length && (lines[i].trim() === '' || /^[ \t]/.test(lines[i]) || /^- /.test(lines[i]))) i += 1;
            return lines.slice(from, i);
        };
        if (!PROMPT_KEYS.has(name)) {
            continued();
            continue;
        }
        if (BLOCK_SCALAR.test(value)) {
            const body = continued();
            if (body.some((l) => /^\t|^ *\t/.test(l) || /^- /.test(l))) return { skip: `the block scalar ${name} is indented with a tab` };
            kept.push(line, ...body);
        } else if (plainScalar(value)) {
            if (i < lines.length && /^[ \t]/.test(lines[i])) return { skip: `the key ${name} continues on an indented line` };
            kept.push(`${name}:${value === '' ? '' : ` ${value}`}`);
        } else {
            return { skip: `the key ${name} holds a value this reader does not accept` };
        }
    }
    const front = kept.map((l) => `${l}${eol}`).join('');
    return { text: `---${eol}${front}---${eol}${text.slice(closed)}` };
}

const inside = (root, target) => target === root || target.startsWith(root + path.sep);

const O_FILE = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const O_DIR = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY;

/**
 * The real path of what descriptor `fd` is open on, from the kernel: it cannot be redirected after the open. Without
 * /proc (a developer machine) the path is resolved and must be the very same file as the descriptor, which still needs a
 * link in the path to be swapped twice to get past; the images are Linux.
 */
function realOfFd(api, fd, abs, stat) {
    try {
        return api.readlinkSync(`/proc/self/fd/${fd}`);
    } catch (e) {
        if (!absent(e)) throw new Skip(`cannot resolve ${abs}: ${e.code}`);
    }
    const real = api.realpathSync(abs);
    const same = api.statSync(real);
    if (same.dev !== stat.dev || same.ino !== stat.ino) throw new Skip(`${abs} changed while it was read`);
    return real;
}

/**
 * Opens `abs` for what it is, never for what a path said a moment ago: no link is followed at the last component
 * (O_NOFOLLOW), the descriptor is a regular file or directory on the checkout's device, and its real path from the kernel
 * is `abs` itself, so a link anywhere in the path, swapped in after the walk, fails here. A file is read from that same
 * descriptor, to a size cap; a directory is only checked and closed.
 */
function openChecked(api, ctx, abs, directory) {
    if (!inside(ctx.top, abs)) throw new Skip(`${abs} is outside the checkout`);
    let fd;
    try {
        fd = api.openSync(abs, directory ? O_DIR : O_FILE);
    } catch (e) {
        throw new Skip(`cannot open ${abs}: ${e.code}`);
    }
    try {
        const stat = api.fstatSync(fd);
        if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Skip(`${abs} is not a ${directory ? 'directory' : 'regular file'}`);
        if (stat.dev !== ctx.dev) throw new Skip(`${abs} is on another device`);
        const real = realOfFd(api, fd, abs, stat);
        if (real !== abs) throw new Skip(`${abs} is reached through a link`);
        if (directory) return null;
        if (stat.size > MAX_FILE) throw new Skip(`${abs} is larger than ${MAX_FILE} bytes`);
        if (ctx.total + stat.size > MAX_TOTAL) throw new Skip('more than the total size one start copies');
        const body = Buffer.alloc(stat.size);
        let got = 0;
        while (got < body.length) {
            const n = api.readSync(fd, body, got, body.length - got, got);
            if (n === 0) break;
            got += n;
        }
        ctx.total += got;
        return { body: body.subarray(0, got), mode: stat.mode };
    } finally {
        api.closeSync(fd);
    }
}

/**
 * Every regular file under `dir` as an absolute path built from the walk, nothing followed: a link anywhere is a Skip for
 * the whole tree, a directory is opened and checked before it is listed, and anything that is not a file or directory
 * (a socket, a pipe) is a Skip. `dir` itself is the tree's root.
 */
function filesUnder(api, ctx, dir, onLink) {
    const out = [];
    const walk = (current, rel) => {
        openChecked(api, ctx, current, true);
        let entries;
        try {
            entries = api.readdirSync(current, { withFileTypes: true });
        } catch (e) {
            if (absent(e)) return;
            throw new Skip(`cannot read ${current}: ${e.code}`);
        }
        for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const at = path.join(current, entry.name);
            if (entry.isSymbolicLink()) {
                onLink(`${path.join(rel, entry.name)} is a link`);
                continue;
            }
            if (entry.isDirectory()) walk(at, path.join(rel, entry.name));
            else if (entry.isFile()) out.push({ rel: path.join(rel, entry.name), abs: at });
            else onLink(`${path.join(rel, entry.name)} is neither a file nor a directory`);
            if (out.length > MAX_ENTRIES) throw new Skip(`${dir} holds more than ${MAX_ENTRIES} files`);
        }
    };
    walk(dir, '');
    return out;
}

/** The entries of one folder, [] when it is absent. */
function listFolder(api, folder) {
    try {
        return api.readdirSync(folder, { withFileTypes: true });
    } catch (e) {
        if (absent(e)) return [];
        return refuse(`cannot read ${folder}: ${e.code}`);
    }
}

/** Whether anything is at `p`, a link to a bundle not installed yet included (existsSync follows it and says no). */
function present(api, p) {
    try {
        api.lstatSync(p);
        return true;
    } catch (e) {
        if (absent(e)) return false;
        return refuse(`cannot read ${p}: ${e.code}`);
    }
}

/** 0755 for a source file that was executable, 0644 otherwise: nothing is ever writable by group or others. */
const modeOf = (mode) => ((mode & 0o111) !== 0 ? 0o755 : 0o644);

/**
 * The whole copy. `api` is the filesystem (the real one; a test swaps one that moves things between the walk and the
 * read), `log` takes one line per skipped item. Returns the number of agents and commands copied beside the skills.
 */
function main(argv, { api = fs, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
    const [workdir, worktreeRoot, configDir, managedView, repoSkillsDir] = argv;
    if (!workdir || !configDir || !managedView || !repoSkillsDir) {
        refuse('usage: repo-skills.cjs <workdir> <worktree root> <config dir> <managed view dir> <repo skills dir>');
    }
    const skip = (why) => log(`repo-skills: skipped ${why}`);
    const real = (p, what) => {
        try {
            return api.realpathSync(p);
        } catch (e) {
            return refuse(`cannot resolve ${what} '${p}': ${e.code}`);
        }
    };
    const top = real(worktreeRoot || workdir, 'checkout');
    const start = real(workdir, 'workdir');
    if (!inside(top, start)) refuse(`workdir ${start} is outside the checkout ${top}`);
    const ctx = { top, dev: api.statSync(top).dev, total: 0 };

    // What an earlier start copied goes first, so nothing outlives the checkout it came from.
    const manifestPath = path.join(configDir, MANIFEST);
    let previous = [];
    try {
        previous = JSON.parse(api.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
        if (!absent(e) && !(e instanceof SyntaxError)) refuse(`cannot read ${manifestPath}: ${e.code}`);
    }
    for (const rel of Array.isArray(previous) ? previous : []) {
        if (typeof rel !== 'string' || rel.startsWith('/') || rel.split('/').includes('..')) continue;
        if (!KIND_DIRS.includes(rel.split('/')[0])) continue;
        api.rmSync(path.join(configDir, rel), { recursive: true, force: true });
    }

    // The skills directory is rebuilt every start: one that is a link or not ours is refused, never emptied.
    try {
        const stat = api.lstatSync(repoSkillsDir);
        if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid()) {
            refuse(`${repoSkillsDir} is not a directory of ours`);
        }
        for (const entry of api.readdirSync(repoSkillsDir)) {
            api.rmSync(path.join(repoSkillsDir, entry), { recursive: true, force: true });
        }
    } catch (e) {
        if (e instanceof Refusal) throw e;
        if (!absent(e)) refuse(`cannot reset ${repoSkillsDir}: ${e.code ?? e.message}`);
    }
    api.mkdirSync(repoSkillsDir, { recursive: true, mode: 0o755 });
    api.chmodSync(repoSkillsDir, 0o755);

    const taken = (kind, name) => {
        if (name.startsWith(RESERVED_PREFIX)) return true;
        if (kind === 'skills' && present(api, path.join(managedView, name))) return true;
        return kind !== 'skills' && present(api, path.join(configDir, kind, name));
    };

    const copied = [];
    const place = (kind, name, files, record) => {
        // Every file is read, from a checked descriptor, and sanitized before any is written, so a refused file leaves no
        // half-copied skill behind.
        const label = (rel) => path.posix.join(kind, name, rel);
        const out = [];
        let current = '';
        try {
            for (const file of files) {
                current = file.rel;
                const read = openChecked(api, ctx, file.abs, false);
                let body = read.body;
                if (/\.md$/i.test(file.rel) && (kind !== 'skills' || path.basename(file.rel).toUpperCase() === 'SKILL.MD')) {
                    const clean = sanitize(body.toString('utf8'));
                    if (clean.skip) throw new Skip(clean.skip);
                    body = Buffer.from(clean.text, 'utf8');
                }
                out.push({ rel: file.rel, body, mode: modeOf(read.mode) });
            }
        } catch (e) {
            if (e instanceof Skip) return skip(`${label(current)}: ${e.message}`);
            throw e;
        }
        const into = kind === 'skills' ? repoSkillsDir : path.join(configDir, kind);
        api.mkdirSync(into, { recursive: true });
        for (const file of out) {
            const to = path.join(into, name, file.rel);
            api.mkdirSync(path.dirname(to), { recursive: true, mode: 0o755 });
            api.writeFileSync(to, file.body, { mode: file.mode });
            api.chmodSync(to, file.mode);
            // A umask can narrow the directories just made; the tool uid must be able to enter every one.
            if (kind === 'skills') for (let dir = path.dirname(to); dir !== into; dir = path.dirname(dir)) api.chmodSync(dir, 0o755);
        }
        if (kind === 'skills') api.symlinkSync(path.join(into, name), path.join(managedView, name));
        else copied.push(record);
    };

    const seen = { skills: new Set(), agents: new Set(), commands: new Set() };
    for (let dir = start; ; dir = path.dirname(dir)) {
        const base = path.join(dir, '.claude');
        // Nearest folder first: the same name higher up never replaces it.
        const skills = path.join(base, 'skills');
        for (const entry of listFolder(api, skills)) {
            const name = entry.name;
            if (seen.skills.has(name)) continue;
            seen.skills.add(name);
            if (entry.isSymbolicLink()) {
                skip(`skills/${name}: it is a link`);
                continue;
            }
            if (!entry.isDirectory() || taken('skills', name)) continue;
            let linked = '';
            let files;
            try {
                files = filesUnder(api, ctx, path.join(skills, name), (why) => {
                    linked = linked || why;
                });
            } catch (e) {
                if (e instanceof Skip) {
                    skip(`skills/${name}: ${e.message}`);
                    continue;
                }
                throw e;
            }
            if (linked) skip(`skills/${name}: ${linked}`);
            else if (files.length > 0) place('skills', name, files);
        }
        for (const kind of ['agents', 'commands']) {
            const folder = path.join(base, kind);
            if (listFolder(api, folder).length === 0) continue;
            let files;
            try {
                files = filesUnder(api, ctx, folder, (why) => skip(`${kind}/${why}`));
            } catch (e) {
                if (e instanceof Skip) {
                    skip(`${kind}: ${e.message}`);
                    continue;
                }
                throw e;
            }
            for (const file of files.filter((f) => /\.md$/i.test(f.rel))) {
                const name = file.rel;
                if (seen[kind].has(name)) continue;
                seen[kind].add(name);
                if (!taken(kind, name)) place(kind, '', [{ rel: name, abs: file.abs }], `${kind}/${name}`);
            }
        }
        if (dir === top || path.dirname(dir) === dir) break;
    }

    api.mkdirSync(configDir, { recursive: true });
    api.writeFileSync(manifestPath, `${JSON.stringify(copied)}\n`, { mode: 0o600 });
    return copied.length;
}

module.exports = { main, sanitize, Refusal, MAX_FILE, MAX_TOTAL };

if (require.main === module) {
    try {
        const count = main(process.argv.slice(2));
        process.stdout.write(`${JSON.stringify({ copied: count })}\n`);
    } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        process.stderr.write(`repo-skills: ${e.message}\n`);
        process.exit(REFUSED);
    }
}
