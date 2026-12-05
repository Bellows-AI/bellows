#!/usr/bin/env node
'use strict';
// The checkout's own Claude Code skills, agents and commands, as a sanitized copy in the CLI's user-level directories.
//
//   repo-skills.cjs <workdir> <worktree root, or ''> <config dir> <managed view dir>
//
// The CLI starts with `--setting-sources user`, which ignores everything a repository declares as settings, and with that
// every project `.claude/skills`, `agents` and `commands` folder. Those are prompts, and a repository's instructions are
// kept, so this copies them into <config dir>/{skills,agents,commands} before the CLI starts, minus every frontmatter key
// that makes a file run something: hooks, MCP and LSP servers, a shell, a tool grant, a permission mode. The body is
// copied byte for byte. This file is the image's, run by the entrypoint; nothing the repository holds decides what is
// copied or how.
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
/** Frontmatter keys Claude Code 2.1.333 reads that start code, a server, a shell or a tool grant. */
const EXECUTION_KEYS = new Set([
    'hooks',
    'mcpServers',
    'lspServers',
    'monitors',
    'channels',
    'workflows',
    'settings',
    'userConfig',
    'outputStyles',
    'themes',
    'agents',
    'shell',
    'allowed-tools',
    'permissionMode',
    'initialPrompt',
]);
const KIND_DIRS = ['skills', 'agents', 'commands'];
const MAX_ENTRIES = 5000;

const refuse = (why) => {
    process.stderr.write(`repo-skills: ${why}\n`);
    process.exit(REFUSED);
};
const skip = (why) => process.stderr.write(`repo-skills: skipped ${why}\n`);
const absent = (e) => e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

/**
 * `text` with the execution keys removed from its leading frontmatter block, or null when a key is spelled in a way this
 * cannot judge (a merge key or an alias) and the file is therefore not copied. No frontmatter is no change.
 */
function sanitize(text) {
    const open = /^---[ \t]*\r?\n/.exec(text);
    if (!open) return text;
    const rest = text.slice(open[0].length);
    const close = /^---[ \t]*(\r?\n|$)/m.exec(rest);
    if (!close) return text;
    const front = rest.slice(0, close.index);
    const lines = front.split(/(?<=\n)/);
    let drop = false;
    const kept = [];
    for (const line of lines) {
        if (/^\s*<<\s*:/.test(line) || /^\S[^:]*:\s*[&*!]/.test(line) || /^\s*-?\s*[&*]\w/.test(line)) return null;
        const key = /^(['"]?)([A-Za-z_][\w-]*)\1[ \t]*:/.exec(line);
        if (key) drop = EXECUTION_KEYS.has(key[2]);
        else if (/^\S/.test(line) && !/^(-\s|#)/.test(line)) drop = false;
        if (!drop) kept.push(line);
    }
    return text.slice(0, open[0].length) + kept.join('') + rest.slice(close.index);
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
            else if (stat.isFile()) out.push({ rel: path.join(rel, entry.name), real });
            if (out.length > MAX_ENTRIES) return refuse(`${dir} holds more than ${MAX_ENTRIES} files`);
        }
    };
    walk(dir, '');
    return escaped ? null : out;
}

const [workdir, worktreeRoot, configDir, managedView] = process.argv.slice(2);
if (!workdir || !configDir) refuse('usage: repo-skills.cjs <workdir> <worktree root> <config dir> <managed view dir>');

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
    return present(path.join(configDir, kind, name));
};

const copied = [];
const place = (kind, name, files, record) => {
    const into = path.join(configDir, kind);
    fs.mkdirSync(into, { recursive: true });
    for (const file of files) {
        const to = path.join(into, name, file.rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        let body = fs.readFileSync(file.real);
        if (/\.md$/i.test(file.rel) && (kind !== 'skills' || path.basename(file.rel).toUpperCase() === 'SKILL.MD')) {
            const text = sanitize(body.toString('utf8'));
            if (text === null) return skip(`${kind}/${name}/${file.rel}: a frontmatter key this cannot judge`);
            body = Buffer.from(text, 'utf8');
        }
        fs.writeFileSync(to, body, { mode: 0o644 });
    }
    copied.push(record);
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
        else if (files.length > 0 && !taken('skills', name)) place('skills', name, files, `skills/${name}`);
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
