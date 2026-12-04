// Convert an Atlassian Document Format (ADF) document to markdown-ish plain text, or extract a
// plan-linear-issue spec from it. The document arrives as JSON on stdin; there is no network and
// no dependency. `node adf.mjs text` prints the converted text; `node adf.mjs spec` prints the
// spec's code-block text and exits 0 only when the document holds an expand titled exactly
// "Spec (plan-issue v1)" with exactly one child — a code block — whose first line is the spec
// marker; otherwise it prints nothing and exits 1. Malformed JSON exits 2.
import { readFileSync } from 'node:fs';

const MARKER = '<!-- plan-linear-issue spec v1 -->';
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
if (mode !== 'text' && mode !== 'spec') {
    process.stderr.write('usage: node adf.mjs text|spec\n');
    process.exit(2);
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
