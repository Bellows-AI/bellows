/**
 * Subagents: prompt files in the OpenCode agent format that tasks, subtasks and child tasks work by. Not the saved
 * agents of `agents.ts`, which are started for external work and hold a bot account, connections and a workflow.
 */

export const MAX_SUBAGENT_NAME_CHARS = 100;
/** A file path without `.md`, or the frontmatter's own name: segments of letters, digits, `.`, `_` and `-`. */
const SUBAGENT_NAME = /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/;

export const isSubagentName = (value: unknown): value is string =>
    typeof value === 'string' && value.length <= MAX_SUBAGENT_NAME_CHARS && SUBAGENT_NAME.test(value);

export interface SubagentDefinition {
    readonly name: string;
    readonly description: string | null;
    /** The model the file asks for, as written (`provider/model#variant`); null when it names none. */
    readonly model: string | null;
    /** The file's permission rules as text: shown to the caller, enforced by nothing here. */
    readonly permissions: string | null;
    readonly prompt: string;
}

export type ParsedSubagent =
    | { ok: true; subagent: SubagentDefinition }
    | { ok: false; reason: 'malformed' | 'not_offered' };

interface Entry {
    readonly value: string;
    readonly block: string[];
}

/** The top-level keys of the frontmatter, each with the lines below it. */
function entriesOf(lines: readonly string[]): Map<string, Entry> {
    const entries = new Map<string, Entry>();
    let current: Entry | null = null;
    for (const line of lines) {
        const top = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(line);
        if (top) {
            current = { value: (top[2] ?? '').trim(), block: [] };
            entries.set(top[1] as string, current);
        } else if (current !== null) {
            current.block.push(line);
        }
    }
    return entries;
}

const orNull = (text: string): string | null => (text === '' ? null : text);

/** A scalar: quoted, plain (a trailing comment dropped) or a `>` / `|` block. */
function textOf(entry: Entry | undefined): string | null {
    if (entry === undefined) return null;
    if (/^[>|][+-]?$/.test(entry.value)) {
        const joiner = entry.value.startsWith('>') ? ' ' : '\n';
        return orNull(
            entry.block
                .map((line) => line.trim())
                .join(joiner)
                .trim()
        );
    }
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(entry.value);
    return orNull(quoted ? (quoted[2] as string) : entry.value.replace(/\s+#.*$/, '').trim());
}

/** A rule set as written, without the indentation its lines share. */
function rulesOf(entry: Entry | undefined): string | null {
    if (entry === undefined) return null;
    const lines = entry.block.filter((line) => line.trim() !== '');
    const shared = Math.min(...lines.map((line) => line.length - line.trimStart().length));
    return orNull([entry.value, ...lines.map((line) => line.slice(shared))].filter((line) => line !== '').join('\n'));
}

/** One agent file. `fallbackName` is its path below the agents folder without `.md`. */
export function parseSubagent(text: string, fallbackName: string): ParsedSubagent {
    const lines = text
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n')
        .split('\n');
    const end = lines[0]?.trimEnd() === '---' ? lines.findIndex((line, at) => at > 0 && line.trimEnd() === '---') : -1;
    if (end === -1) return { ok: false, reason: 'malformed' };
    const entries = entriesOf(lines.slice(1, end));
    const on = (key: string) => textOf(entries.get(key)) === 'true';
    if (textOf(entries.get('mode')) === 'primary' || on('hidden') || on('disabled') || on('disable')) {
        return { ok: false, reason: 'not_offered' };
    }
    const name = textOf(entries.get('name')) ?? fallbackName;
    const prompt = lines
        .slice(end + 1)
        .join('\n')
        .trim();
    if (!isSubagentName(name) || prompt === '') return { ok: false, reason: 'malformed' };
    return {
        ok: true,
        subagent: {
            name,
            description: textOf(entries.get('description')),
            model: textOf(entries.get('model')),
            permissions: rulesOf(entries.get('permissions') ?? entries.get('permission')),
            prompt,
        },
    };
}

export type SubagentSource = 'repo' | 'org';

/** The subagent a thread was started as, kept on its root. The instructions themselves are in the root's command. */
export interface JobSubagent {
    readonly name: string;
    /** Where it was kept: in the run's repository, or by the organization. */
    readonly source: SubagentSource;
    /** Its path in the repository; null for one of the organization. */
    readonly path: string | null;
    /** The commit it was read at, or `v<n>`, the organization's version. */
    readonly revision: string;
    readonly description: string | null;
    readonly model: string | null;
}

/** The command of a run that works as a subagent: the request first (it names the task), the instructions below. */
export const subagentCommand = (request: string, subagent: Pick<SubagentDefinition, 'name' | 'prompt'>): string =>
    `${request}\n\n---\nWork as the subagent "${subagent.name}" and follow its instructions below. They describe how to work; the request above says what to do. They give no access beyond what this run has.\n\n${subagent.prompt}`;
