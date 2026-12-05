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

const refuse = (why) => {
    process.stderr.write(`repo-skills: ${why}\n`);
    process.exit(REFUSED);
};
const skip = (why) => process.stderr.write(`repo-skills: skipped ${why}\n`);
const absent = (e) => e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

const KEY_LINE = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const BLOCK_SCALAR = /^[|>][+-]?$/;
const SINGLE_QUOTED = /^'(?:[^']|'')*'$/;
const DOUBLE_QUOTED = /^"[^"\\]*"$/;
const PLAIN_START = /^[[\]{}&*!|>'"%@`#,]|^[?-](?:\s|$)/;

/** Whether `value` is a single-line scalar this reader keeps: plain without YAML syntax, or simply quoted. */
function plainScalar(value) {
    if (value === '' || SINGLE_QUOTED.test(value) || DOUBLE_QUOTED.test(value)) return true;
    return !PLAIN_START.test(value) && !/[\t]/.test(value) && !/: |:$| #/.test(value);
}

/**
 * The file with its frontmatter rebuilt from the prompt keys alone, `{ text }`, or `{ skip }` with the reason the file
 * is not copied. The reader is strict, and anything it does not accept skips the whole file: a first line that is not
 * exactly `---`, no closing `---`, a lone carriage return, a line that is not blank, a comment, an indented continuation
 * or a plain `key: value` at column 0 (so no flow mapping, quoted or escaped key, tag, anchor, alias, merge key or second
 * document), a key twice, a kept key whose value is not one plain or quoted scalar line or a block scalar. A dropped key
 * takes every following indented, blank or `- ` line with it. A file with no frontmatter is copied unchanged; the body
 * after the closing line is never touched.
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
        const value = rest.trimEnd();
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

/** The real path of `p` when it stays inside `root`; null when it leaves it or dangles. */
function contained(root, p) {
    let real;
    try {
        real = fs.realpathSync(p);
    } catch (e) {
        if (absent(e)) return null;
        return refuse(`cannot read ${p}: ${e.code}`);
    }
    return inside(root, real) ? real : null;
}

/** Every regular file under `dir`, relative, symlinks followed only inside `root`; null when any entry escapes. */
function filesUnder(root, dir) {
    const out = [];
    let escaped = false;
    const walk = (current, rel) => {
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch (e) {
            if (absent(e)) return;
            return refuse(`cannot read ${current}: ${e.code}`);
        }
        for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const at = path.join(current, entry.name);
            let real = at;
            if (entry.isSymbolicLink()) {
                real = contained(root, at);
                if (real === null) {
                    escaped = true;
                    continue;
                }
            }
            let stat;
            try {
                stat = fs.statSync(real);
            } catch (e) {
                if (absent(e)) continue;
                return refuse(`cannot read ${at}: ${e.code}`);
            }
            if (stat.isDirectory()) walk(real, path.join(rel, entry.name));
            else if (stat.isFile()) out.push({ rel: path.join(rel, entry.name), real, mode: stat.mode });
            if (out.length > MAX_ENTRIES) return refuse(`${dir} holds more than ${MAX_ENTRIES} files`);
        }
    };
    walk(dir, '');
    return escaped ? null : out;
}

const [workdir, worktreeRoot, configDir, managedView, repoSkillsDir] = process.argv.slice(2);
if (!workdir || !configDir || !managedView || !repoSkillsDir) {
    refuse('usage: repo-skills.cjs <workdir> <worktree root> <config dir> <managed view dir> <repo skills dir>');
}

const real = (p, what) => {
    try {
        return fs.realpathSync(p);
    } catch (e) {
        return refuse(`cannot resolve ${what} '${p}': ${e.code}`);
    }
};
const top = real(worktreeRoot || workdir, 'checkout');
const start = real(workdir, 'workdir');
if (!inside(top, start)) refuse(`workdir ${start} is outside the checkout ${top}`);

// What an earlier start copied goes first, so nothing outlives the checkout it came from.
const manifestPath = path.join(configDir, MANIFEST);
let previous = [];
try {
    previous = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (e) {
    if (!absent(e) && !(e instanceof SyntaxError)) refuse(`cannot read ${manifestPath}: ${e.code}`);
}
for (const rel of Array.isArray(previous) ? previous : []) {
    if (typeof rel !== 'string' || rel.startsWith('/') || rel.split('/').includes('..')) continue;
    if (!KIND_DIRS.includes(rel.split('/')[0])) continue;
    fs.rmSync(path.join(configDir, rel), { recursive: true, force: true });
}

// The skills directory is rebuilt every start: one that is a link or not ours is refused, never emptied.
try {
    const stat = fs.lstatSync(repoSkillsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid()) {
        refuse(`${repoSkillsDir} is not a directory of ours`);
    }
    for (const entry of fs.readdirSync(repoSkillsDir)) {
        fs.rmSync(path.join(repoSkillsDir, entry), { recursive: true, force: true });
    }
} catch (e) {
    if (!absent(e)) refuse(`cannot reset ${repoSkillsDir}: ${e.code ?? e.message}`);
}
fs.mkdirSync(repoSkillsDir, { recursive: true, mode: 0o755 });
fs.chmodSync(repoSkillsDir, 0o755);

/** Whether anything is at `p`, a link to a bundle not installed yet included (existsSync follows it and says no). */
const present = (p) => {
    try {
        fs.lstatSync(p);
        return true;
    } catch (e) {
        if (absent(e)) return false;
        return refuse(`cannot read ${p}: ${e.code}`);
    }
};

const taken = (kind, name) => {
    if (name.startsWith(RESERVED_PREFIX)) return true;
    if (kind === 'skills' && managedView && present(path.join(managedView, name))) return true;
    return kind !== 'skills' && present(path.join(configDir, kind, name));
};

const copied = [];
/** 0755 for a source file that was executable, 0644 otherwise: nothing is ever writable by group or others. */
const modeOf = (file) => ((file.mode & 0o111) !== 0 ? 0o755 : 0o644);
const place = (kind, name, files, record) => {
    // Every file is read and checked before any is written, so a refused file leaves no half-copied skill behind.
    const out = [];
    for (const file of files) {
        let body = fs.readFileSync(file.real);
        if (/\.md$/i.test(file.rel) && (kind !== 'skills' || path.basename(file.rel).toUpperCase() === 'SKILL.MD')) {
            const clean = sanitize(body.toString('utf8'));
            if (clean.skip) return skip(`${path.posix.join(kind, name, file.rel)}: ${clean.skip}`);
            body = Buffer.from(clean.text, 'utf8');
        }
        out.push({ rel: file.rel, body, mode: modeOf(file) });
    }
    const into = kind === 'skills' ? repoSkillsDir : path.join(configDir, kind);
    fs.mkdirSync(into, { recursive: true });
    for (const file of out) {
        const to = path.join(into, name, file.rel);
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o755 });
        fs.writeFileSync(to, file.body, { mode: file.mode });
        fs.chmodSync(to, file.mode);
        // A umask can narrow the directories just made; the tool uid must be able to enter every one.
        if (kind === 'skills') for (let dir = path.dirname(to); dir !== into; dir = path.dirname(dir)) fs.chmodSync(dir, 0o755);
    }
    if (kind === 'skills') {
        fs.symlinkSync(path.join(into, name), path.join(managedView, name));
    } else {
        copied.push(record);
    }
};

const seen = { skills: new Set(), agents: new Set(), commands: new Set() };
for (let dir = start; ; dir = path.dirname(dir)) {
    const base = path.join(dir, '.claude');
    // Nearest folder first: the same name higher up never replaces it.
    const skills = path.join(base, 'skills');
    for (const entry of safeList(skills)) {
        const name = entry.name;
        if (seen.skills.has(name)) continue;
        seen.skills.add(name);
        const files = skillFiles(top, path.join(skills, name));
        if (files === null) skip(`skills/${name}: a link leaves the checkout`);
        else if (files.length > 0 && !taken('skills', name)) place('skills', name, files);
    }
    for (const kind of ['agents', 'commands']) {
        const folder = path.join(base, kind);
        const files = safeList(folder).length === 0 ? [] : filesUnder(top, folder);
        if (files === null) {
            skip(`${kind}: a link leaves the checkout`);
            continue;
        }
        for (const file of files.filter((f) => /\.md$/i.test(f.rel))) {
            const name = file.rel;
            if (seen[kind].has(name)) continue;
            seen[kind].add(name);
            if (!taken(kind, name)) place(kind, '', [{ rel: name, real: file.real }], `${kind}/${name}`);
        }
    }
    if (dir === top || path.dirname(dir) === dir) break;
}

fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(manifestPath, `${JSON.stringify(copied)}\n`, { mode: 0o600 });
process.stdout.write(`${JSON.stringify({ copied: copied.length })}\n`);

/** The entries of one folder, [] when it is absent; a skill is a directory (or a link inside the checkout to one). */
function safeList(folder) {
    try {
        return fs.readdirSync(folder, { withFileTypes: true });
    } catch (e) {
        if (absent(e)) return [];
        return refuse(`cannot read ${folder}: ${e.code}`);
    }
}

/** The files of one skill folder, or null when a link inside it leaves the checkout. */
function skillFiles(root, dir) {
    const at = contained(root, dir);
    if (at === null) return null;
    let stat;
    try {
        stat = fs.statSync(at);
    } catch {
        return [];
    }
    return stat.isDirectory() ? filesUnder(root, at) : [];
}
