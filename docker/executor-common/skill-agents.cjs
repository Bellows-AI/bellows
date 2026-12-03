#!/usr/bin/env node
'use strict';
// Links the baked fix agents into the CLI's agents directory while the fix skill is offered.
//
//   skill-agents.cjs <source dir> <agents dir> <hidden list, comma-separated>
//
// Only a symlink whose target lies inside <source dir> is ours: it is removed on every start and re-made
// unless the fix skill is hidden. A dangling link named like a baked agent is a leftover of an older
// layout, and is replaced too; any other dangling link, a regular file or a foreign link stays.
// Every refusal is one stderr line and exit 78.
const fs = require('node:fs');
const path = require('node:path');

const REFUSED = 78;
const refuse = (why) => {
    process.stderr.write(`skill-agents: ${why}\n`);
    process.exit(REFUSED);
};
const [src, agents, hidden = ''] = process.argv.slice(2);
if (!src || !agents) refuse('usage: skill-agents.cjs <source dir> <agents dir> <hidden list>');

// The source is read before anything is removed: the dangling rule below needs the baked names.
// An unreadable source is refused only after the links are cleaned, so a start always leaves the
// agents directory consistent with what it could read.
let sources = null;
let srcError = null;
try {
    sources = fs.readdirSync(src).filter((name) => name.endsWith('.md'));
} catch (err) {
    srcError = err.code === 'ENOENT' ? null : err.code; // absent is fine: no agents baked, nothing to link
}

let entries;
try {
    entries = fs.readdirSync(agents);
} catch (err) {
    if (err.code !== 'ENOENT') refuse(`cannot read ${agents}: ${err.code}`);
    try {
        fs.mkdirSync(agents, { recursive: true });
    } catch (made) {
        refuse(`cannot create ${agents}: ${made.code}`);
    }
    entries = [];
}
for (const name of entries) {
    const entry = path.join(agents, name);
    let target;
    try {
        target = fs.readlinkSync(entry);
    } catch {
        continue; // not a link, or unreadable: never ours to remove
    }
    if (target.startsWith(src + path.sep)) {
        try {
            fs.unlinkSync(entry);
        } catch (err) {
            refuse(`cannot remove ${entry}: ${err.code}`);
        }
        continue;
    }
    // A link an older layout baked can dangle once its target is gone; one named like a baked
    // agent is replaced, any other dangling link stays. "Dangling" is a confirmed absence of the
    // target only: ENOENT and ENOTDIR. Any other stat failure is unconfirmed — the link stays and
    // the run refuses, never deleting on a read it could not make.
    if (!sources?.includes(name)) continue;
    try {
        fs.statSync(entry);
        continue; // resolves, and not into the source dir: a foreign link by a baked name
    } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') refuse(`cannot read ${entry}: ${err.code}`);
        try {
            fs.unlinkSync(entry);
        } catch (unlinkErr) {
            refuse(`cannot remove ${entry}: ${unlinkErr.code}`);
        }
    }
}
if (hidden.split(',').includes('factory-fix')) process.exit(0);
if (srcError) refuse(`cannot read ${src}: ${srcError}`);
if (!sources) process.exit(0); // no agents baked: nothing to link

for (const name of sources) {
    try {
        fs.symlinkSync(path.join(src, name), path.join(agents, name));
    } catch (err) {
        if (err.code !== 'EEXIST') refuse(`cannot link ${name}: ${err.code}`);
    }
}
