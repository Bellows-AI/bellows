import { stripAnsi } from './runner.js';

/** How many characters of one output line the activity report may carry. */
const ACTIVITY_LIMIT = 200;

/** What `docker/claude-executor/claude-progress.cjs` prints that is not the agent's own text. */
const CLAUDE_LINE =
    /^(?:Claude session started\.|Asked a question — waiting for an answer on the task page\.|Running (?:[A-Z][A-Za-z]*|mcp__\S+)\.)$/;
/** OpenCode's session header; it is the one line of its own it prints without an escape. */
const OPENCODE_HEADER = /^> \S.* · \S+$/;
/** The OpenCode tools that print a body under their head line. */
const BLOCK_TOOL = /^[$←#] /;

type OutputLine = { kind: 'tool' | 'body' | 'gap' | 'text'; text: string };

/**
 * The output's lines by who wrote them. OpenCode starts every line of its own with an escape and prints the
 * agent's text bare; a tool's body ends at a line holding only an escape. web/src/run-output.ts copies this rule.
 */
function outputLines(raw: string): OutputLine[] {
    const lines = raw.split(/\r?\n/).map((line): OutputLine => {
        const text = stripAnsi(line).trimEnd();
        if (line.startsWith('\x1b')) return { kind: text.trim() === '' ? 'gap' : 'tool', text };
        return { kind: CLAUDE_LINE.test(text) || OPENCODE_HEADER.test(text) ? 'tool' : 'text', text };
    });
    lines.forEach((head, at) => {
        if (head.kind !== 'tool' || !BLOCK_TOOL.test(head.text)) return;
        let end = at + 1;
        while (lines[end]?.kind === 'text') end += 1;
        if (lines[end]?.kind !== 'gap') return;
        for (const line of lines.slice(at + 1, end)) line.kind = 'body';
    });
    return lines;
}

/** Cut by code point after a whole word, ending in an ellipsis. */
function clipText(text: string, max: number): string {
    const points = [...text];
    if (points.length <= max) return text;
    const head = points.slice(0, max - 1).join('');
    const space = head.search(/\s\S*$/);
    return `${(space > 0 ? head.slice(0, space) : head).replace(/[\s,;:.!?]+$/, '')}…`;
}

/**
 * The agent's current activity, read off the newest output tail: the newest tool line, or, while the agent
 * writes, the first line of what it is writing. A heuristic by design: the stream is the CLI's to format.
 */
export function currentActivity(tail: string | null): string | null {
    if (tail === null) return null;
    const lines = outputLines(tail);
    const newest = lines.findLastIndex((line) => line.text.trim() !== '');
    if (newest < 0) return null;
    let start = newest;
    if (lines[newest]!.kind === 'body') {
        while (lines[start]!.kind === 'body') start -= 1;
    } else if (lines[newest]!.kind === 'text') {
        for (let at = newest; lines[at]?.kind === 'text'; at -= 1) {
            if (lines[at]!.text.trim() !== '') start = at;
        }
    }
    return clipText(lines[start]!.text.trim(), ACTIVITY_LIMIT);
}
