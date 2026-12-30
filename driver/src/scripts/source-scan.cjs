// @ts-check
'use strict';
// A digest of the tree a subtask reads, to tell whether it changed while the subtask ran. Run as a supervised step in
// the supervisor container, which mounts the source read-only: it reads nothing but metadata and writes nothing.
//
// The digest is a sha256 over the entries in path order: relative path, type, size, mtime and ctime in nanoseconds.
// A program can set mtime back but not ctime, so an edit that was undone still shows, and a file made and removed
// again changes its directory's ctime. No file events are needed (they do not reach a microVM) and no file contents
// are read. Links are never followed. `.git` is skipped wherever it is, and the volume's own `.factory` at the root
// of the scan: the session files that live there change all the time. An entry that vanishes during the scan is
// part of the digest (its parent changed), not a failure; a directory that cannot be read, or a scan that passes its
// deadline, is a failure the caller reads as "not known".
//
// Env: SOURCE_ROOT (the source mount), SOURCE_CHECKOUT (the checkout inside it, when the run names a repository and
// it exists there), SCAN_DEADLINE_MS. Prints one JSON line: {"ok":true,"digest":"…","entries":N} or {"ok":false,"reason":"…"}.

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SKIP_ANYWHERE = new Set(['.git']);
const SKIP_AT_ROOT = new Set(['.factory']);
const DEFAULT_DEADLINE_MS = 120000;
const DEADLINE_MS = Number(process.env.SCAN_DEADLINE_MS) || DEFAULT_DEADLINE_MS;

/** Throws once the deadline has passed: looked at before every entry, so one large flat directory cannot run past it. */
const checkDeadline = () => {
    if (Date.now() - started > DEADLINE_MS) throw new Error(`the scan passed its ${DEADLINE_MS}ms deadline`);
};

const hash = createHash('sha256');
const started = Date.now();
let entries = 0;

/** @param {string} dir */
const isDirectory = (dir) => {
    try {
        return fs.statSync(dir).isDirectory();
    } catch {
        return false;
    }
};

/** @param {import('node:fs').BigIntStats} stat */
const typeOf = (stat) => {
    if (stat.isDirectory()) return 'd';
    if (stat.isFile()) return 'f';
    if (stat.isSymbolicLink()) return 'l';
    return 'o';
};

/** The entry's lstat, or null when it vanished since it was listed. */
/** @param {string} file */
const lstatOrGone = (file) => {
    try {
        return fs.lstatSync(file, { bigint: true });
    } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
        throw e;
    }
};

/**
 * @param {string} rel
 * @param {import('node:fs').BigIntStats} stat
 */
const record = (rel, stat) => {
    entries += 1;
    hash.update(`${rel}\0${typeOf(stat)}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\n`);
};

/**
 * @param {string} dir
 * @param {string} rel
 */
const walk = (dir, rel) => {
    checkDeadline();
    let names;
    try {
        names = fs.readdirSync(dir);
    } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return;
        throw e;
    }
    names.sort();
    checkDeadline();
    for (const name of names) {
        checkDeadline();
        if (SKIP_ANYWHERE.has(name) || (rel === '' && SKIP_AT_ROOT.has(name))) continue;
        const file = path.join(dir, name);
        const stat = lstatOrGone(file);
        if (stat === null) continue;
        const entry = rel === '' ? name : `${rel}/${name}`;
        record(entry, stat);
        if (stat.isDirectory()) walk(file, entry);
    }
};

try {
    const checkout = process.env.SOURCE_CHECKOUT;
    const root = checkout && isDirectory(checkout) ? checkout : process.env.SOURCE_ROOT;
    if (!root) throw new Error('no SOURCE_ROOT to scan');
    const top = lstatOrGone(root);
    if (top === null) throw new Error(`${root} is not there`);
    record('.', top);
    walk(root, '');
    // A scan that finished past its deadline is no answer either: the caller has stopped waiting.
    checkDeadline();
    process.stdout.write(`${JSON.stringify({ ok: true, digest: hash.digest('hex'), entries })}\n`);
} catch (e) {
    process.stdout.write(`${JSON.stringify({ ok: false, reason: String(e instanceof Error ? e.message : e) })}\n`);
    process.exitCode = 1;
}
