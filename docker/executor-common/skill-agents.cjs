#!/usr/bin/env node
'use strict';
// Links the baked factory-fix agents into the CLI's agents directory while the skill is offered.
//
//   skill-agents.cjs <source dir> <agents dir> <hidden list, comma-separated>
//
// Only a symlink whose target lies inside <source dir> is ours: it is removed on every start and re-made
// unless factory-fix is hidden. A regular file or a foreign link stays; a link whose target cannot be read stays.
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
    if (!target.startsWith(src + path.sep)) continue;
    try {
        fs.unlinkSync(entry);
    } catch (err) {
        refuse(`cannot remove ${entry}: ${err.code}`);
    }
}
if (hidden.split(',').includes('factory-fix')) process.exit(0);

let sources = [];
try {
    sources = fs.readdirSync(src).filter((name) => name.endsWith('.md'));
} catch (err) {
    if (err.code === 'ENOENT') process.exit(0); // no factory-fix agents baked: nothing to link
    refuse(`cannot read ${src}: ${err.code}`);
}
for (const name of sources) {
    try {
        fs.symlinkSync(path.join(src, name), path.join(agents, name));
    } catch (err) {
        if (err.code !== 'EEXIST') refuse(`cannot link ${name}: ${err.code}`);
    }
}
