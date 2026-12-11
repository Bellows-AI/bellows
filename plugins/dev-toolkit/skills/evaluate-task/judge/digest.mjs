// Turn one Claude Code JSONL transcript into an ordered, executor-neutral action timeline.
// Pure: text in, object out. Only the Claude Code shape is understood (`type: "assistant"` entries
// with `tool_use` blocks, `type: "user"` entries with `tool_result` blocks); anything else is
// `{state: "unmeasured", reason}`, never a guess.

import { join, normalize, isAbsolute } from 'node:path/posix';

export const COMMAND_MAX = 200;
export const UNSUPPORTED = 'unsupported transcript format';

export const KIND = { EDIT: 'edit', TEST_RUN: 'test_run', GATE_RUN: 'gate_run', COMMAND: 'command', QUESTION: 'question' };
export const FILE_ROLE = { TEST: 'test', SOURCE: 'source' };

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const QUESTION_TOOL = 'AskUserQuestion';
const BASH_TOOL = 'Bash';

/** A path is a test file when it matches one of these; every other edited path is source. */
export const TEST_PATH_PATTERNS = [
    /(^|\/)(test|tests|__tests__|spec|specs|e2e)\//,
    /\.(test|spec)\.[cm]?[jt]sx?$/,
    /_test\.(go|py)$/,
    /(^|\/)test_[^/]*\.py$/,
];
/** A Bash command is a test run when it matches one of these; one that names a `gate` is a gate run. */
export const TEST_COMMAND_PATTERN = /\b(vitest|jest|mocha|pytest|phpunit|rspec)\b|\b(npm|yarn|pnpm)\s+(run\s+)?test\b|\bgo\s+test\b|\bcargo\s+test\b/;
export const GATE_COMMAND_PATTERN = /\bgates?\b/;

export const roleOf = (path) => (TEST_PATH_PATTERNS.some((p) => p.test(path)) ? FILE_ROLE.TEST : FILE_ROLE.SOURCE);

const parseLines = (raw) =>
    raw
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .flatMap((l) => {
            try {
                const v = JSON.parse(l);
                return v && typeof v === 'object' ? [v] : [];
            } catch {
                return [];
            }
        });

const blocksOf = (entry) => (Array.isArray(entry.message?.content) ? entry.message.content : []);
const isClaude = (entries) =>
    entries.some((e) => (e.type === 'assistant' || e.type === 'user') && e.message && typeof e.message === 'object');

const resultText = (block) =>
    typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? block.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
          : '';

/** `{failed, exitCode}` of a tool_result: the error flag, and the `Exit code N` line Bash prints. */
const outcomeOf = (block) => {
    const m = /^Exit code (\d+)/m.exec(resultText(block));
    const exitCode = m ? Number(m[1]) : null;
    return { failed: block.is_error === true || (exitCode !== null && exitCode !== 0), exitCode };
};

const stepOf = (block, at) => {
    const input = block.input ?? {};
    if (EDIT_TOOLS.has(block.name)) {
        const path = input.file_path ?? input.notebook_path;
        if (typeof path !== 'string') return [];
        return [{ kind: KIND.EDIT, at, via: 'tool', tool: block.name, files: [{ path, role: roleOf(path) }] }];
    }
    if (block.name === QUESTION_TOOL) return [{ kind: KIND.QUESTION, at, files: [] }];
    if (block.name === BASH_TOOL && typeof input.command === 'string') {
        return bashSteps(input.command, at);
    }
    return [];
};

const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g;
/** The command with every heredoc body removed: what the shell runs, not what it is fed. */
const withoutBodies = (command) => command.replace(HEREDOC, '$3');
const TASK_CHECKOUT = /^\/task\/[^/]+\/(.+)$/;
const unquote = (t) => t.replace(/^(["'])(.*)\1$/, '$2');

/** A path as the agent wrote it, made absolute against a leading `cd`, and repo-relative under the task checkout. */
const resolvePath = (path, cwd) => {
    const full = isAbsolute(path) || !cwd ? path : join(cwd, path);
    return TASK_CHECKOUT.exec(normalize(full))?.[1] ?? normalize(full);
};

/** The files a `sed -i` / `perl -pi` segment names: the positional arguments after the script. */
const inPlaceFiles = (tokens) => {
    const positional = [];
    let scripted = false;
    for (let i = 0; i < tokens.length; i++) {
        if (/^-[a-zA-Z]*[ef]$/.test(tokens[i]) || tokens[i] === '--expression') {
            scripted = true;
            i++;
        } else if (!tokens[i].startsWith('-')) positional.push(unquote(tokens[i]));
    }
    return scripted ? positional : positional.slice(1);
};

const PY_NODE_WRITES = [
    /\bopen\(\s*['"]([^'"]+)['"]\s*,\s*['"][wa]/g,
    /\b(?:writeFileSync|appendFileSync)\(\s*['"]([^'"]+)['"]/g,
];
const PY_VAR_WRITE = /\bopen\(\s*(\w+)\s*,\s*['"][wa]/g;
const matches = (re, text) => [...text.matchAll(re)];

/**
 * The file writes a Bash command makes, `{index, paths}` each (`index` orders them against a test run),
 * with paths resolved against a leading `cd`. A write whose path cannot be read has `paths: []`.
 */
export const shellWrites = (command) => {
    const flat = withoutBodies(command);
    const cwd = /^\s*cd\s+(\S+)\s*(?:;|&&|\n)/.exec(flat)?.[1];
    const writes = [];
    const add = (index, paths) =>
        writes.push({ index, paths: paths.filter((p) => !p.startsWith('/dev/')).map((p) => resolvePath(p, cwd)) });
    for (const m of matches(/\bcat\s+>>?\s*(\S+)/g, flat)) add(m.index, [unquote(m[1])]);
    for (const m of matches(/\btee\s+(?:-a\s+)?([^\s|;&]+)/g, flat)) add(m.index, [unquote(m[1])]);
    for (const m of matches(/\b(sed|perl)\b([^\n;&|]*)/g, flat)) {
        const inPlace = m[1] === 'sed' ? /(^|\s)(-[a-zA-Z]*i|--in-place)/.test(m[2]) : /(^|\s)-[a-zA-Z]*i/.test(m[2]);
        if (inPlace) add(m.index, inPlaceFiles(m[2].match(/"[^"]*"|'[^']*'|\S+/g) ?? []));
    }
    // An interpreter's heredoc body (or `-c`/`-e` script) is a script that may write files.
    const scripts = matches(new RegExp(HEREDOC.source, 'g'), command)
        .filter((m) => /\b(python3?|node)\b/.test(command.slice(command.lastIndexOf('\n', m.index) + 1, m.index)))
        .map((m) => ({ index: m.index, text: m[4] }));
    if (/\b(python3?\s+-c|node\s+-e)\b/.test(flat)) scripts.push({ index: 0, text: flat });
    for (const { index, text } of scripts) {
        const found = PY_NODE_WRITES.flatMap((re) => matches(re, text).map((m) => m[1]));
        const named = matches(PY_VAR_WRITE, text).map((m) => matches(new RegExp(`\\b${m[1]}\\s*=\\s*['"]([^'"]+)['"]`, 'g'), text)[0]?.[1]);
        const anyWrite = found.length > 0 || named.length > 0 || /write_text|writeFileSync|appendFileSync|\bopen\(.*,\s*['"][wa]b?['"]/.test(text);
        if (anyWrite) add(index, [...found, ...named.filter(Boolean)]);
    }
    if (/\b(git\s+apply|apply_patch)\b/.test(flat)) {
        const patch = [...command.matchAll(/^\+\+\+ b\/(\S+)|^\*\*\* (?:Update|Add) File: (\S+)/gm)].map((m) => m[1] ?? m[2]);
        add(flat.search(/\b(git\s+apply|apply_patch)\b/), patch);
    }
    return writes;
};

/** The steps one Bash command makes: an `edit` for what it writes, a run for what it runs, in command order. */
const bashSteps = (command, at) => {
    const flat = withoutBodies(command);
    const runKind = GATE_COMMAND_PATTERN.test(flat) ? KIND.GATE_RUN : TEST_COMMAND_PATTERN.test(flat) ? KIND.TEST_RUN : KIND.COMMAND;
    const writes = shellWrites(command);
    const paths = [...new Set(writes.flatMap((w) => w.paths))];
    const text = command.slice(0, COMMAND_MAX);
    const run = { kind: runKind, at, command: text, failed: null, exitCode: null, files: [] };
    if (writes.length === 0) return [run];
    const edit = {
        kind: KIND.EDIT,
        at,
        via: 'shell',
        command: text,
        files: paths.map((path) => ({ path, role: roleOf(path) })),
        ...(paths.length === 0 ? { inferred: true } : {}),
    };
    if (runKind === KIND.COMMAND) return [edit];
    const runAt = flat.search(runKind === KIND.GATE_RUN ? GATE_COMMAND_PATTERN : TEST_COMMAND_PATTERN);
    return runAt < Math.min(...writes.map((w) => w.index)) ? [run, edit] : [edit, run];
};

const isRun = (s) => s.kind === KIND.TEST_RUN || s.kind === KIND.GATE_RUN;

/** The digest of `raw` (the transcript text); `meta` is merged in (run, session, truncation). */
export const digest = (raw, meta = {}) => {
    // A subagent's entries (`isSidechain`) are not the main agent's actions.
    const entries = parseLines(raw).filter((e) => e.isSidechain !== true);
    if (!isClaude(entries)) return { ...meta, state: 'unmeasured', reason: UNSUPPORTED };
    const steps = [];
    const byToolUse = new Map();
    for (const entry of entries) {
        if (entry.type === 'assistant') {
            for (const block of blocksOf(entry)) {
                if (block.type !== 'tool_use') continue;
                for (const step of stepOf(block, typeof entry.timestamp === 'string' ? entry.timestamp : null)) {
                    step.index = steps.length;
                    steps.push(step);
                    // The outcome belongs to the step that runs something, not to the write before it.
                    if (typeof block.id === 'string' && 'failed' in step) byToolUse.set(block.id, step);
                }
            }
        } else if (entry.type === 'user') {
            for (const block of blocksOf(entry)) {
                const step = block.type === 'tool_result' ? byToolUse.get(block.tool_use_id) : null;
                if (step && 'failed' in step) Object.assign(step, outcomeOf(block));
            }
        }
    }
    const first = (role) => steps.find((s) => s.kind === KIND.EDIT && s.files.some((f) => f.role === role))?.index ?? null;
    const firstTestEditIndex = first(FILE_ROLE.TEST);
    const firstSourceEditIndex = first(FILE_ROLE.SOURCE);
    const before = firstSourceEditIndex === null ? [] : steps.filter((s) => s.index < firstSourceEditIndex && isRun(s));
    const lastEdit = steps.findLast((s) => s.kind === KIND.EDIT)?.index ?? -1;
    return {
        ...meta,
        state: 'measured',
        steps,
        summary: {
            firstTestEditIndex,
            firstSourceEditIndex,
            testRunsBeforeFirstSourceEdit: before.length,
            failingTestRunBeforeFirstSourceEdit: firstSourceEditIndex === null ? null : before.some((s) => s.failed === true),
            shellEdits: steps.filter((s) => s.via === 'shell').length,
            testRunsAfterLastEdit: steps.filter((s) => s.index > lastEdit && isRun(s)).length,
        },
    };
};
