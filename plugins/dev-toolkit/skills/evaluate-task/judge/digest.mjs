// Turn one Claude Code JSONL transcript into an ordered, executor-neutral action timeline.
// Pure: text in, object out. Only the Claude Code shape is understood (`type: "assistant"` entries
// with `tool_use` blocks, `type: "user"` entries with `tool_result` blocks); anything else is
// `{state: "unmeasured", reason}`, never a guess.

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
        if (typeof path !== 'string') return null;
        return { kind: KIND.EDIT, at, tool: block.name, files: [{ path, role: roleOf(path) }] };
    }
    if (block.name === QUESTION_TOOL) return { kind: KIND.QUESTION, at, files: [] };
    if (block.name === BASH_TOOL && typeof input.command === 'string') {
        const kind = GATE_COMMAND_PATTERN.test(input.command)
            ? KIND.GATE_RUN
            : TEST_COMMAND_PATTERN.test(input.command)
              ? KIND.TEST_RUN
              : KIND.COMMAND;
        return { kind, at, command: input.command.slice(0, COMMAND_MAX), failed: null, exitCode: null, files: [] };
    }
    return null;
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
                const step = stepOf(block, typeof entry.timestamp === 'string' ? entry.timestamp : null);
                if (!step) continue;
                step.index = steps.length;
                steps.push(step);
                if (typeof block.id === 'string') byToolUse.set(block.id, step);
            }
        } else if (entry.type === 'user') {
            for (const block of blocksOf(entry)) {
                const step = block.type === 'tool_result' ? byToolUse.get(block.tool_use_id) : null;
                if (step && 'failed' in step) Object.assign(step, outcomeOf(block));
            }
        }
    }
    const first = (role) => steps.find((s) => s.kind === KIND.EDIT && s.files[0].role === role)?.index ?? null;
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
            testRunsAfterLastEdit: steps.filter((s) => s.index > lastEdit && isRun(s)).length,
        },
    };
};
