#!/usr/bin/env node
// Checks a requirements contract (specs/<name>/requirements.yaml): ids, references, conditions, source quotes.
//   sh contract.sh check <requirements.yaml>...
// Prints `file:line:col: error: …` per finding; for a valid contract, where its sources resolve, its review
// state and its questions, open or decided. Exit: 0 valid, 1 errors found, 2 usage.
// An approval is bound to the content by `approval: sha256:…`; an edit after it exits 1 until the owner approves again.
// It does not decide whether the rules conflict or leave an input out: spec-solve.mjs does.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';

/** The one command for all the tools. The launcher says where it is, since it may run them from a cache. */
const LAUNCHER = process.env.DT_CONTRACT ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'contract.sh');
const FORMAT = 1;
const NAME = /^[a-z]+(_[a-z]+)*$/;

/** The header's scalar fields and what each must look like. */
const HEADER = {
    format: (v) => (v === FORMAT ? null : `must be ${FORMAT}, the only format this checker reads`),
    id: (v) => (typeof v === 'string' && /^[a-z]+(-[a-z]+)*$/.test(v) ? null : 'must be a kebab-case name'),
    revision: (v) => (Number.isInteger(v) && v > 0 ? null : 'must be a whole number from 1'),
    review: (v) => (v === 'pending' || v === 'approved' ? null : 'must be pending or approved'),
    approval: (v) =>
        v === undefined || (typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v))
            ? null
            : 'must be sha256:<64 hex>',
    origin: (v) => (typeof v === 'string' ? null : 'must be text'),
    scope: (v) => (typeof v === 'string' ? null : 'must be text'),
};

/**
 * Each section: what its ids look like, and its fields. A field is `text`, `texts`, `condition`, `type`,
 * `values`, or `ref:<section>[,<section>]` (one id or a list). A trailing `?` makes it optional.
 */
const SECTIONS = {
    sources: { id: /^S\d+$/, fields: { path: 'text', quote: 'text' } },
    inputs: { id: /^[a-z]+\.[a-z]+(_[a-z]+)*$/, fields: { type: 'type', values: 'values?', meaning: 'text' } },
    events: { id: NAME, fields: { meaning: 'text', changes: 'ref:inputs?' } },
    actions: { id: NAME, fields: { by: 'text', meaning: 'text', changes: 'ref:inputs?' } },
    assumptions: {
        id: /^A\d+$/,
        fields: { statement: 'text', sources: 'ref:sources,unknowns?', excludes: 'condition?', open: 'ref:unknowns?' },
    },
    guarantees: {
        id: /^R\d+$/,
        fields: {
            statement: 'text',
            sources: 'ref:sources,unknowns',
            assumes: 'ref:assumptions?',
            when: 'condition',
            must: 'ref:actions?',
            must_not: 'ref:actions?',
            eventually: 'ref:actions?',
            open: 'ref:unknowns?',
        },
    },
    scenarios: {
        id: /^R\d+\.S\d+$/,
        fields: { name: 'text', after: 'ref:events,actions?', when: 'condition', then: 'ref:actions' },
    },
    decisions: {
        id: /^D\d+$/,
        fields: {
            by: 'text',
            when: 'condition',
            then: 'ref:actions',
            because: 'ref:guarantees',
            open: 'ref:unknowns?',
        },
    },
    unknowns: { id: /^U\d+$/, fields: { question: 'text', today: 'text', options: 'texts', decided: 'text?' } },
};
const OBLIGATIONS = ['must', 'must_not', 'eventually'];

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const textOf = (node) => (isScalar(node) && isText(node.value) ? String(node.value) : undefined);
const listOf = (node) => (isSeq(node) ? node.items : [node]);
const show = (node) => JSON.stringify(node?.toJSON?.() ?? null);

/**
 * @param {string} text the contract
 * @param {(path: string) => string | null} readSource a cited file's text by repo path, null when there is none
 */
export function checkContract(text, readSource) {
    const lines = new LineCounter();
    // Duplicate keys are found by the parser; every other rule is checked on the nodes, which keep their position.
    const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false });
    /** @type {{ line: number, col: number, message: string }[]} */
    const errors = [];
    const at = (offset, message) => errors.push({ ...lines.linePos(offset), message });
    const report = (node, message) => at(node?.range?.[0] ?? 0, message);
    const result = (extra = {}) => ({
        errors: errors.sort((a, b) => a.line - b.line || a.col - b.col),
        contract: errors.length === 0 ? doc.toJSON() : null,
        spans: {},
        ...extra,
    });

    for (const problem of doc.errors) at(problem.pos[0], problem.message);
    if (errors.length > 0) return result();
    if (!isMap(doc.contents)) {
        report(doc.contents, 'a contract is a map of sections');
        return result();
    }

    /** The fields of a map by name, each unknown one reported. */
    const fieldsOf = (map, known, what) => {
        const fields = new Map();
        for (const { key, value } of map.items) {
            if (known.includes(key.value)) fields.set(key.value, value);
            else report(key, `${what}: unknown field ${show(key)}`);
        }
        return fields;
    };

    const top = fieldsOf(doc.contents, [...Object.keys(HEADER), ...Object.keys(SECTIONS)], 'contract');
    for (const [name, problemOf] of Object.entries(HEADER)) {
        const node = top.get(name);
        const absent = problemOf(undefined) === null ? null : 'is missing';
        const problem = node === undefined ? absent : problemOf(isScalar(node) ? node.value : null);
        if (problem) report(node ?? doc.contents, `${name} ${problem}`);
    }

    // First pass: every id, so that a reference may point forward.
    const byId = new Map();
    const entries = [];
    for (const [section, { id: shape, fields: known }] of Object.entries(SECTIONS)) {
        const list = top.get(section);
        if (!isSeq(list) || list.items.length === 0) {
            report(list ?? doc.contents, `${section} must be a list with at least one entry`);
            continue;
        }
        for (const node of list.items) {
            if (!isMap(node)) {
                report(node, `${section}: an entry is a map with an id`);
                continue;
            }
            const idNode = node.get('id', true);
            const id = textOf(idNode);
            if (id === undefined || !shape.test(id)) {
                report(idNode ?? node, `${section}: id must match ${shape.source}, not ${show(idNode)}`);
                continue;
            }
            const fields = fieldsOf(node, ['id', ...Object.keys(known)], id);
            const entry = { id, section, node, idNode, fields };
            const first = byId.get(id);
            if (first) {
                const { line } = lines.linePos(first.idNode.range[0]);
                report(idNode, `duplicate id ${id}, first used on line ${line}`);
            } else byId.set(id, entry);
            entries.push(entry);
        }
    }

    const referenced = new Set();
    const checkRefs = (node, sections, what) => {
        const nodes = listOf(node);
        if (nodes.length === 0) report(node, `${what} names nothing`);
        for (const ref of nodes) {
            const id = textOf(ref);
            const target = id === undefined ? undefined : byId.get(id);
            if (!target || !sections.includes(target.section)) {
                report(ref, `${what}: ${show(ref)} is not defined in ${sections.join(' or ')}`);
                continue;
            }
            referenced.add(id);
            // A question is `open` until it is decided; only then is it a source.
            const decided = target.fields.has('decided');
            if (target.section === 'unknowns' && decided === what.endsWith('.open'))
                report(ref, `${what}: ${id} is ${decided ? 'decided' : 'not decided'}`);
        }
    };

    /** The literals an input takes, or undefined when its own entry is broken (reported there). */
    const valuesOf = (input) => {
        if (textOf(input.fields.get('type')) === 'bool') return [true, false];
        const values = input.fields.get('values');
        return isSeq(values) ? values.items.map((item) => item.value) : undefined;
    };

    const checkCondition = (node, what) => {
        if (!isMap(node) || node.items.length === 0) {
            report(node, `${what}: unsupported expression ${show(node)}: a condition is a map of input: value`);
            return;
        }
        for (const { key, value } of node.items) {
            const input = byId.get(key.value);
            if (input?.section !== 'inputs') {
                report(key, `${what}: ${show(key)} is not defined in inputs`);
                continue;
            }
            const allowed = valuesOf(input);
            const literals = listOf(value);
            if (literals.length === 0) report(value, `${what}: ${key.value} allows no value`);
            for (const literal of literals) {
                if (!allowed || (isScalar(literal) && allowed.includes(literal.value))) continue;
                report(
                    literal ?? key,
                    `${what}: unsupported expression ${show(literal)}: ${key.value} is one of ${allowed.join(', ')}, or a list of them`
                );
            }
        }
    };

    const checkValues = (entry, node) => {
        const isEnum = textOf(entry.fields.get('type')) === 'enum';
        if (isEnum !== (node !== undefined)) report(node ?? entry.node, `${entry.id}: values go with type enum only`);
        if (node === undefined) return;
        if (!isSeq(node)) {
            report(node, `${entry.id}: values must be a list`);
            return;
        }
        const seen = new Set();
        for (const item of node.items) {
            const value = textOf(item);
            if (value === undefined || !NAME.test(value) || seen.has(value))
                report(item, `${entry.id}: values must be distinct names, not ${show(item)}`);
            seen.add(value);
        }
        if (seen.size === 0) report(node, `${entry.id}: values names nothing`);
    };

    // Second pass: every field of every entry.
    for (const entry of entries) {
        for (const [name, spec] of Object.entries(SECTIONS[entry.section].fields)) {
            const node = entry.fields.get(name);
            const kind = spec.replace('?', '');
            const what = `${entry.id}.${name}`;
            if (kind === 'values') checkValues(entry, node);
            else if (node === undefined) {
                if (!spec.endsWith('?')) report(entry.node, `${entry.id}: ${name} is missing`);
            } else if (kind === 'condition') checkCondition(node, what);
            else if (kind.startsWith('ref:')) checkRefs(node, kind.slice('ref:'.length).split(','), what);
            else if (kind === 'type') {
                if (!['bool', 'enum'].includes(textOf(node) ?? '')) report(node, `${what} must be bool or enum`);
            } else {
                const texts = kind === 'texts' && isSeq(node) && node.items.length > 0 ? node.items : [node];
                for (const item of texts) if (textOf(item) === undefined) report(item, `${what} must be text`);
            }
        }
    }

    /** @type {Record<string, { path: string, line: number, col: number }>} */
    const spans = {};
    for (const { id, section, node, idNode, fields } of entries) {
        if (section === 'guarantees') {
            if (!OBLIGATIONS.some((name) => fields.has(name)))
                report(node, `${id}: needs one of ${OBLIGATIONS.join(', ')}`);
            const statement = textOf(fields.get('statement'));
            if (statement && !/\bSHALL\b/.test(statement))
                report(fields.get('statement'), `${id}.statement must say SHALL`);
        } else if (section === 'scenarios') {
            const guarantee = id.split('.')[0] ?? '';
            if (byId.get(guarantee)?.section !== 'guarantees')
                report(idNode, `${id}: ${guarantee} is not defined in guarantees`);
        } else if (section === 'decisions') {
            const by = textOf(fields.get('by'));
            for (const ref of fields.has('then') ? listOf(fields.get('then')) : []) {
                const actor = textOf(byId.get(textOf(ref) ?? '')?.fields.get('by'));
                if (by && actor && actor !== by)
                    report(ref, `${id}: ${show(ref)} is an action of the ${actor}, not the ${by}`);
            }
        } else if (section === 'unknowns') {
            if (!referenced.has(id))
                report(idNode, `${id}: no entry names it in open or sources, so nobody would see it`);
        } else if (section === 'sources') {
            const path = textOf(fields.get('path'));
            const quote = textOf(fields.get('quote'));
            if (!path || !quote) continue;
            const source = readSource(path);
            const offset = source?.indexOf(quote) ?? -1;
            if (source === null) report(fields.get('path'), `${id}: ${path} is not a file of this repository`);
            else if (offset < 0) report(fields.get('quote'), `${id}: ${path} does not contain this quote`);
            else if (source.includes(quote, offset + 1))
                report(fields.get('quote'), `${id}: ${path} contains this quote more than once`);
            else {
                const before = source.slice(0, offset).split('\n');
                spans[id] = { path, line: before.length, col: (before.at(-1) ?? '').length + 1 };
            }
        }
    }
    return result({ spans });
}

/** A value with every map's keys in one order, so that only what a contract says changes its hash. */
const ordered = (value) => {
    if (Array.isArray(value)) return value.map(ordered);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.keys(value)
            .sort()
            .map((key) => [key, ordered(value[key])])
    );
};

/** What an approval is bound to: everything the contract says, without its review state. Comments do not count. */
export function hashOf({ review: _review, approval: _approval, ...content }) {
    return `sha256:${createHash('sha256')
        .update(JSON.stringify(ordered(content)))
        .digest('hex')}`;
}

/** `approved` only for the very content the owner approved; `changed` when it was edited since, or never bound. */
export function approvalOf(contract) {
    if (contract.review !== 'approved') return 'pending';
    return contract.approval === hashOf(contract) ? 'approved' : 'changed';
}

/** The repository a file lies in; for a file outside of any, the one this runs in, or else the working directory. */
export function rootOf(file) {
    const above = (dir) => {
        if (existsSync(join(dir, '.git'))) return dir;
        return dirname(dir) === dir ? null : above(dirname(dir));
    };
    const here = realpathSync(process.cwd());
    return above(dirname(realpathSync(file))) ?? above(here) ?? here;
}

/**
 * Reads the files a contract cites, from the contract's own repository. A path that leaves the repository or names no
 * file is null, any other failure throws.
 */
export function readerFor(contractFile) {
    const root = rootOf(contractFile);
    return (path) => {
        const file = join(root, path);
        const inside = relative(root, file);
        if (isAbsolute(path) || inside.startsWith('..') || !statSync(file, { throwIfNoEntry: false })?.isFile())
            return null;
        return readFileSync(file, 'utf8');
    };
}

/** A path as one shell word. */
export const quoted = (path) => (/^[\w./@-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`);

/** How to run one of the tools from the root of a repository. */
export function commandFor(verb, root) {
    const inside = relative(root, LAUNCHER);
    return `sh ${quoted(inside.startsWith('..') ? LAUNCHER : inside)} ${verb}`;
}

/** The command: prints through `print` and answers the exit code. */
export function main(files, print = console.log) {
    if (files.length === 0) {
        print('usage: contract.sh check <requirements.yaml>...');
        return 2;
    }
    let failed = false;
    for (const file of files) {
        let text;
        try {
            text = readFileSync(file, 'utf8');
        } catch (e) {
            print(`${file}: cannot be read: ${e instanceof Error ? e.message : e}`);
            return 2;
        }
        const { errors, contract, spans } = checkContract(text, readerFor(file));
        for (const { line, col, message } of errors) print(`${file}:${line}:${col}: error: ${message}`);
        if (contract === null) {
            failed = true;
            continue;
        }
        const { id: name, revision, review } = contract;
        const approval = approvalOf(contract);
        if (approval === 'changed') {
            failed = true;
            print(
                `${file}: error: ${name} revision ${revision} is not what was approved: its content is ${hashOf(contract)}`
            );
        } else print(`${file}: ${name} revision ${revision} is valid, review ${review}, content ${hashOf(contract)}`);
        for (const [id, { path, line, col }] of Object.entries(spans)) print(`  ${id} ${path}:${line}:${col}`);
        for (const { id, question, decided } of contract.unknowns)
            print(decided ? `  decided ${id}: ${question} ${decided}` : `  open ${id}: ${question}`);
    }
    return failed ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = main(process.argv.slice(2));
}
