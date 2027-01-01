/** One block of a run's text. `at` is its first line's number: a stable key while the text only grows. */
export interface TextPart {
    at: number;
    kind: 'tool' | 'text';
    text: string;
}

const ESC_CODE = 27;
const BEL_CODE = 7;
const ESC = String.fromCharCode(ESC_CODE);
const BEL = String.fromCharCode(BEL_CODE);
const ESCAPES = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}.`, 'g');

/** Terminal escapes removed: the page shows text, not a terminal. */
export const plainOutput = (text: string): string => text.replace(ESCAPES, '');

// The line rule of driver/src/activity.ts, copied: the driver shares no code.
const CLAUDE_LINE =
    /^(?:Claude session started\.|Asked a question — waiting for an answer on the task page\.|Running (?:[A-Z][A-Za-z]*|mcp__\S+)\.)$/;
const OPENCODE_HEADER = /^> \S.* · \S+$/;
const BLOCK_TOOL = /^[$←#] /;

interface OutputLine {
    kind: 'tool' | 'body' | 'gap' | 'text';
    text: string;
}

function outputLines(raw: string): OutputLine[] {
    const lines = raw.split(/\r?\n/).map((line): OutputLine => {
        const text = plainOutput(line).trimEnd();
        if (line.startsWith(ESC)) return { kind: text.trim() === '' ? 'gap' : 'tool', text };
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

/** Consecutive lines of one kind as one part; a blank line ends a prose paragraph. */
function partsOf(lines: OutputLine[]): TextPart[] {
    const parts: TextPart[] = [];
    let open: OutputLine['kind'] | null = null;
    lines.forEach(({ kind, text }, at) => {
        if (kind === 'gap' || (kind === 'text' && text === '')) {
            open = null;
            return;
        }
        const last = parts.at(-1);
        if (last && open === kind && kind !== 'tool') last.text += `\n${text}`;
        else parts.push({ at, kind: kind === 'text' ? 'text' : 'tool', text });
        open = kind;
    });
    return parts;
}

/** A run's output as tool lines and prose paragraphs, in order. */
export const outputParts = (raw: string): TextPart[] => partsOf(outputLines(raw));

/** The agent's own text as paragraphs; single line breaks stay inside one. */
export const paragraphsOf = (text: string): TextPart[] =>
    partsOf(text.split(/\r?\n/).map((line) => ({ kind: 'text', text: line.trimEnd() })));
