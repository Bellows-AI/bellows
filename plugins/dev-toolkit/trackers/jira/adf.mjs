// Convert an Atlassian Document Format (ADF) document to markdown-ish plain text, or extract a
// plan-issue spec from it. The document arrives as JSON on stdin; there is no network and
// no dependency. `node adf.mjs text` prints the converted text; `node adf.mjs spec` prints the
// spec's code-block text and exits 0 only when the document holds an expand titled exactly
// "Spec (plan-issue v1)" with exactly one child — a code block — whose first line is the spec
// marker; otherwise it prints nothing and exits 1. Malformed JSON exits 2. `node adf.mjs build
// <spec-file>` turns the tables: it prints the ADF document a publish writes — the marker line
// as a paragraph, the spec's Why section as paragraphs, and the whole file byte for byte in one
// markdown code block inside that titled expand. `node adf.mjs comment <file>` turns a plain-text
// comment into a document: blank-line separated paragraphs, single newlines as hard breaks.
import { readFileSync } from 'node:fs';

const MARKER = '<!-- plan-issue spec v1 -->';
const SPEC_TITLE = 'Spec (plan-issue v1)';
const FENCE = '```';

// Inline content: text (link marks become markdown links), mentions become @name, cards, emoji,
// dates, statuses and attachments render what they carry in their attrs, hard breaks become line
// breaks, and an unknown node keeps its text.
const inline = (nodes) =>
    (nodes ?? [])
        .map((node) => {
            if (node === null || node === undefined) return '';
            if (node.type === 'text') {
                const link = (node.marks ?? []).find((mark) => mark?.type === 'link');
                const href = link?.attrs?.href;
                const text = node.text ?? '';
                return href ? `[${text}](${href})` : text;
            }
            if (node.type === 'inlineCard') return node.attrs?.url ?? '';
            if (node.type === 'mention') {
                const name = String(node.attrs?.text ?? node.attrs?.id ?? '');
                // A real mention's text already starts with @; the fallback does not.
                return name.startsWith('@') ? name : name ? `@${name}` : '';
            }
            if (node.type === 'emoji') return node.attrs?.text ?? node.attrs?.shortName ?? '';
            if (node.type === 'date') {
                // ADF carries the timestamp as a string of epoch milliseconds; a number is
                // accepted too, and an unparsable value renders raw rather than vanishing.
                const ts = node.attrs?.timestamp;
                const ms = Number(ts);
                return ts !== null && ts !== undefined && ts !== '' && Number.isFinite(ms)
                    ? new Date(ms).toISOString()
                    : (ts ?? '');
            }
            if (node.type === 'status') return node.attrs?.text ?? '';
            if (node.type === 'media') return '[attachment]';
            if (node.type === 'hardBreak') return '\n';
            return inline(node.content ?? []);
        })
        .join('');

const codeText = (node) => (node.content ?? []).map((child) => child?.text ?? '').join('');

const listItem = (item) =>
    (item.content ?? [])
        .map((child) => (child?.type === 'paragraph' ? inline(child.content) : block(child)))
        .join(' ');

const block = (node) => {
    switch (node?.type) {
        case 'paragraph':
            return inline(node.content);
        case 'heading':
            return `${'#'.repeat(Math.min(Math.max(node.attrs?.level ?? 1, 1), 6))} ${inline(node.content)}`;
        case 'bulletList':
            return (node.content ?? []).map((item) => `- ${listItem(item)}`).join('\n');
        case 'orderedList':
            return (node.content ?? []).map((item, index) => `${index + 1}. ${listItem(item)}`).join('\n');
        case 'codeBlock':
            return `${FENCE}\n${codeText(node)}\n${FENCE}`;
        case 'blockCard':
        case 'embedCard':
            return node.attrs?.url ?? '';
        case 'mediaSingle':
            return '[attachment]';
        default:
            // Unknown nodes keep their text.
            return inline(node.content ?? []);
    }
};

const text = (doc) =>
    (doc?.content ?? [])
        .map((node) => block(node))
        .filter((chunk) => chunk !== '')
        .join('\n\n');

const mode = process.argv[2];
if (mode !== 'text' && mode !== 'spec' && mode !== 'build' && mode !== 'comment') {
    process.stderr.write('usage: node adf.mjs text|spec|build <spec-file>|comment <file>\n');
    process.exit(2);
}

if (mode === 'comment') {
    // A plain-text comment: the file is read raw. Paragraphs split on blank lines; inside one,
    // lines are text nodes joined by hard breaks. Empty chunks are dropped.
    let raw;
    try {
        if (!process.argv[3]) throw new Error('no file');
        raw = readFileSync(process.argv[3], 'utf8');
    } catch {
        process.stderr.write('usage: node adf.mjs text|spec|build <spec-file>|comment <file>\n');
        process.exit(2);
    }
    const content = raw
        .split(/\n\s*\n/)
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk !== '')
        .map((chunk) => ({
            type: 'paragraph',
            content: chunk
                .split('\n')
                .flatMap((line, index) => [
                    ...(index > 0 ? [{ type: 'hardBreak' }] : []),
                    { type: 'text', text: line },
                ]),
        }));
    process.stdout.write(JSON.stringify({ type: 'doc', version: 1, content }));
    process.exit(0);
}

if (mode === 'build') {
    // The publish contract's description: the marker line as a paragraph, the Why section's
    // blank-line-separated chunks as text-only paragraphs, and the file's bytes — read raw, no
    // trimming — as the single code block of the titled expand. The code text cannot be empty:
    // the caller's usage check requires the marker as the first line.
    const file = process.argv[3];
    let spec;
    try {
        if (!file) throw new Error('no file');
        spec = readFileSync(file, 'utf8');
    } catch {
        process.stderr.write('usage: node adf.mjs build <spec-file>\n');
        process.exit(2);
    }
    const lines = spec.split('\n');
    const why = lines.findIndex((line) => line.trim() === '## Why');
    const body = [];
    if (why !== -1) {
        for (let i = why + 1; i < lines.length; i += 1) {
            if (lines[i].startsWith('## ')) break;
            body.push(lines[i]);
        }
    }
    const summary = body
        .join('\n')
        .split(/\n\s*\n/)
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk !== '');
    const paragraph = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
    process.stdout.write(
        JSON.stringify({
            type: 'doc',
            version: 1,
            content: [
                paragraph(MARKER),
                ...summary.map(paragraph),
                {
                    type: 'expand',
                    attrs: { title: SPEC_TITLE },
                    content: [
                        {
                            type: 'codeBlock',
                            attrs: { language: 'markdown' },
                            content: [{ type: 'text', text: spec }],
                        },
                    ],
                },
            ],
        })
    );
    process.exit(0);
}

let doc;
try {
    doc = JSON.parse(readFileSync(0, 'utf8'));
} catch {
    process.stderr.write('adf: not JSON on stdin\n');
    process.exit(2);
}

if (mode === 'text') {
    process.stdout.write(doc !== null && typeof doc === 'object' ? text(doc) : '');
    process.exit(0);
}

// Spec mode: the first titled expand that holds exactly one code block whose first line is the
// marker carries the spec; its code text is printed byte for byte.
for (const node of doc !== null && typeof doc === 'object' ? (doc.content ?? []) : []) {
    if (node?.type !== 'expand' || node.attrs?.title !== SPEC_TITLE) continue;
    const children = node.content ?? [];
    if (children.length !== 1 || children[0]?.type !== 'codeBlock') continue;
    const spec = codeText(children[0]);
    if (spec.split('\n', 1)[0] === MARKER) {
        process.stdout.write(spec);
        process.exit(0);
    }
}
process.exit(1);
