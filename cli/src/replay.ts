import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { ArtifactFilters, BoardClient } from './board.js';
import { type InputIo, parseOrUsage, parseWaitTimeout, resolveCommandInput, UsageError } from './input.js';
import { OUTCOME } from './outcome.js';
import type { CommandResult } from './outcome.js';
import { renderArtifactSegments } from './render.js';
import type { ReplayRow, ReplaySide, ReplayTokens, ReplayVerdict, ReplayView } from './replay-routes.js';
import { parseExecutorScope } from './selection.js';
import { BoardError } from './transport.js';
import { USAGE } from './usage.js';

/**
 * `bellows replay …`: an HTTP client of the replay routes (docs/api.md). A replay is a task of its own, so
 * `--wait` is the job wait on the new id and every job command (`job activity`, `job read`, `job stop`) takes its id.
 */

const JSON_OPTION = { json: { type: 'boolean', default: false } } as const;
const DASH = '-';
const COLUMN = 16;
const LABEL = 12;
const HASH_SHORT = 12;
const MS_PER_SECOND = 1000;
const NOT_FOUND_STATUS = 404;
const LIST_LIMIT_MIN = 1;
const LIST_LIMIT_MAX = 100;

type Values = Record<string, string | string[] | boolean | undefined>;
type Options = Record<string, { type: 'string' | 'boolean'; multiple?: boolean; default?: boolean; short?: string }>;
type Wait<Io> = (args: readonly string[], io: Io) => Promise<CommandResult>;
type BoardFor<Io> = (io: Io, deadlineAt?: number) => BoardClient;

/** The positionals a verb takes, exactly: anything else is usage, with the help text. */
function parsed(args: readonly string[], verb: string, shape: string, options: Options) {
    const result = parseOrUsage(() =>
        parseArgs({ args: [...args], allowPositionals: true, options: { ...JSON_OPTION, ...options } })
    );
    const wanted = shape.split(' ').filter(Boolean).length;
    if (result.positionals.length !== wanted) {
        throw new UsageError(`replay ${verb} needs ${shape || 'no arguments'}\n\n${USAGE}`);
    }
    return { positionals: result.positionals, values: result.values as Values };
}

const seconds = (ms: number | null): string => (ms === null ? DASH : `${Math.round(ms / MS_PER_SECOND)} s`);
const count = (value: number | null): string => (value === null ? DASH : String(value));

function tokensText(tokens: ReplayTokens | null): string {
    if (tokens === null) return DASH;
    return `in ${count(tokens.input)} out ${count(tokens.output)} cacheRead ${count(tokens.cacheRead)} cacheCreation ${count(tokens.cacheCreation)}`;
}

function resultText(bundle: ReplaySide['resultBundle']): string {
    if (bundle === null) return 'none';
    if (bundle.state === 'complete') return `complete, ${bundle.bytes} bytes`;
    return bundle.cause === null ? bundle.state : `${bundle.state} (${bundle.cause})`;
}

const gatesText = (side: ReplaySide | null): string =>
    side === null || side.gates.length === 0
        ? DASH
        : side.gates.map((gate) => `${gate.name} ${gate.status}`).join(', ');

export function renderReplayRow(row: ReplayRow): string {
    return [
        row.id,
        row.status,
        row.sourceId ?? DASH,
        row.createdAt,
        row.executor ?? DASH,
        row.model ?? DASH,
        row.startExact ? 'exact' : 'approximate',
    ].join('  ');
}

function overridesText(row: ReplayRow): string {
    const { executor, model, prompt, skills } = row.overrides;
    const parts = [
        executor === undefined ? null : `executor=${executor}`,
        model === undefined ? null : `model=${model}`,
        prompt === undefined ? null : 'prompt=yes',
        skills === undefined ? null : `skills=${skills.join(',')}`,
    ].filter((part) => part !== null);
    return parts.length === 0 ? 'none' : parts.join(' ');
}

function hashText(side: ReplaySide | null): string {
    return side?.environment.gateConfig?.sha256.slice(0, HASH_SHORT) ?? DASH;
}

const verdictLines = (verdicts: ReplayVerdict[]): string[] =>
    verdicts.length === 0
        ? [`${'verdicts'.padEnd(LABEL)}${DASH}`]
        : verdicts.map(
              (v, index) =>
                  `${(index === 0 ? 'verdicts' : '').padEnd(LABEL)}${v.verifier}  ${v.status}  ${v.summary}${v.detailsUrl === null ? '' : `  ${v.detailsUrl}`}`
          );

export function renderReplayView(view: ReplayView): string {
    const { replay: row, comparison } = view;
    const { source } = comparison;
    const line = (label: string, left: string, right: string): string =>
        `${label.padEnd(LABEL)}${left.padEnd(COLUMN)}${right}`.trimEnd();
    return [
        `${'replay'.padEnd(LABEL)}${row.id}  ${row.status}`,
        `${'source'.padEnd(LABEL)}${row.sourceId ?? 'deleted'}`,
        `${'start'.padEnd(LABEL)}${row.startRevision ?? DASH} (${row.startExact ? 'exact' : 'approximate'})`,
        `${'overrides'.padEnd(LABEL)}${overridesText(row)}`,
        '',
        line('', 'source', 'replay'),
        line('status', source?.status ?? DASH, comparison.replay.status),
        line('wall time', seconds(source?.wallClockMs ?? null), seconds(comparison.replay.wallClockMs)),
        line('agent turns', count(source?.agentTurns ?? null), count(comparison.replay.agentTurns)),
        `${'tokens'.padEnd(LABEL)}source  ${tokensText(source?.tokens ?? null)} (${source?.tokenState ?? DASH})`,
        `${''.padEnd(LABEL)}replay  ${tokensText(comparison.replay.tokens)} (${comparison.replay.tokenState})`,
        line('gates', gatesText(source), gatesText(comparison.replay)),
        `${'image'.padEnd(LABEL)}source  ${source?.environment.imageId ?? DASH}`,
        `${''.padEnd(LABEL)}replay  ${comparison.replay.environment.imageId ?? DASH}`,
        `${'gate config'.padEnd(LABEL)}source  ${hashText(source)}`,
        `${''.padEnd(LABEL)}replay  ${hashText(comparison.replay)}`,
        line('result', resultText(source?.resultBundle ?? null), resultText(comparison.replay.resultBundle)),
        `${'diff'.padEnd(LABEL)}${
            comparison.diff === null
                ? DASH
                : `${comparison.diff.files} files, +${comparison.diff.insertions} -${comparison.diff.deletions}`
        }`,
        `${'source PR'.padEnd(LABEL)}${source?.prUrl ?? DASH}`,
        ...verdictLines(view.verdicts),
    ].join('\n');
}

/** The prompt override: `--prompt` text or `--prompt-file` contents, never both. */
async function promptOf(values: Values, io: InputIo): Promise<string | undefined> {
    const text = values.prompt as string | undefined;
    const file = values['prompt-file'] as string | undefined;
    if (text !== undefined && file !== undefined) {
        throw new UsageError(`give the prompt from one source, not --prompt and --prompt-file\n\n${USAGE}`);
    }
    if (text === undefined && file === undefined) return undefined;
    return resolveCommandInput({ positionals: text === undefined ? [] : [text], file }, io);
}

function interrupted(id: string): CommandResult {
    const message = `interrupted — replay ${id} was queued and keeps running; the task on the board was not touched`;
    return {
        outcome: OUTCOME.interrupted,
        data: { id },
        error: { message, code: null, status: null },
        stderr: `${message}\n`,
    };
}

async function create<Io extends InputIo & { signal?: AbortSignal | undefined }>(
    args: readonly string[],
    io: Io,
    boardFor: BoardFor<Io>,
    wait: Wait<Io>
): Promise<CommandResult> {
    const { positionals, values } = parsed(args, 'create', '<task>', {
        executor: { type: 'string' },
        'executor-scope': { type: 'string' },
        model: { type: 'string' },
        prompt: { type: 'string' },
        'prompt-file': { type: 'string' },
        skill: { type: 'string', multiple: true },
        wait: { type: 'boolean', default: false },
        timeout: { type: 'string' },
    });
    const timeout = values.timeout as string | undefined;
    if (timeout !== undefined && values.wait !== true) throw new UsageError(`--timeout needs --wait\n\n${USAGE}`);
    if (timeout !== undefined) parseWaitTimeout(timeout);
    const created = await boardFor(io).createReplay({
        source: positionals[0] as string,
        executor: values.executor as string | undefined,
        executorScope: parseExecutorScope(values['executor-scope'] as string | undefined),
        model: values.model as string | undefined,
        prompt: await promptOf(values, io),
        skills: values.skill as string[] | undefined,
    });
    if (values.wait === true) {
        const waited = await wait(timeout === undefined ? [created.id] : [created.id, '--timeout', timeout], io).catch(
            (error: unknown): CommandResult => {
                // An interrupt is a failed wait too: the person still gets the id of the replay they started.
                if (io.signal?.aborted) return interrupted(created.id);
                if (!(error instanceof BoardError)) throw error;
                throw new BoardError(`replay ${created.id} was queued; ${error.message}`, error.status, error.code);
            }
        );
        const job = (waited.data as { job?: { status?: string } } | undefined)?.job;
        return { ...waited, data: { ...(waited.data as object), id: created.id, status: job?.status ?? null } };
    }
    const note = created.approximate ? '  (approximate start)' : '';
    return { outcome: OUTCOME.ok, data: created, stdout: `queued ${created.id}${note}\n` };
}

async function list<Io extends InputIo>(
    args: readonly string[],
    io: Io,
    boardFor: BoardFor<Io>
): Promise<CommandResult> {
    const { values } = parsed(args, 'list', '', { source: { type: 'string' }, limit: { type: 'string' } });
    const raw = values.limit as string | undefined;
    const limit = raw === undefined ? undefined : Number(raw);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < LIST_LIMIT_MIN || limit > LIST_LIMIT_MAX)) {
        throw new UsageError(`--limit must be an integer ${LIST_LIMIT_MIN}..${LIST_LIMIT_MAX}, got "${raw}"`);
    }
    const replays = await boardFor(io).listReplays({ source: values.source as string | undefined, limit });
    return {
        outcome: OUTCOME.ok,
        data: { replays },
        stdout: replays.map((row) => `${renderReplayRow(row)}\n`).join(''),
    };
}

async function show<Io extends InputIo>(
    args: readonly string[],
    io: Io,
    boardFor: BoardFor<Io>
): Promise<CommandResult> {
    const { positionals } = parsed(args, 'show', '<id>', {});
    const view = await boardFor(io).showReplay(positionals[0] as string);
    return {
        outcome: OUTCOME.ok,
        data: { id: view.replay.id, status: view.replay.status, ...view },
        stdout: `${renderReplayView(view)}\n`,
    };
}

async function diff<Io extends InputIo>(
    args: readonly string[],
    io: Io,
    boardFor: BoardFor<Io>
): Promise<CommandResult> {
    const { positionals } = parsed(args, 'diff', '<id>', {});
    const id = positionals[0] as string;
    const client = boardFor(io);
    let filters: ArtifactFilters = { stream: 'replay-diff' };
    let page = await client.readArtifacts(id, filters);
    if (page.streams.length === 0) throw new BoardError(`no replay-diff stream on ${id}`, NOT_FOUND_STATUS, null);
    // A claim after an infrastructure loss writes its own stream: the board's comparison counts the latest claim only.
    if (page.streams.length > 1) {
        const latest = page.streams.reduce((a, b) => (b.attempt > a.attempt ? b : a));
        filters = { ...filters, attempt: latest.attempt, executor: latest.executor, session: latest.session };
        page = await client.readArtifacts(id, filters);
    }
    const segments = [...page.segments];
    while (page.nextCursor !== null) {
        page = await client.readArtifacts(id, { ...filters, cursor: page.nextCursor });
        segments.push(...page.segments);
    }
    // The text is joined verbatim: a chunk may end inside a line. What the read could not give is said on stderr.
    const flawed = segments.filter((segment) => segment.gapBefore > 0 || segment.text === null);
    const notes = renderArtifactSegments(
        page.streams,
        flawed.map((segment) => ({ ...segment, text: segment.text === null ? null : '' }))
    )
        .split('\n')
        .filter((line) => line.startsWith('# '));
    return {
        outcome: OUTCOME.ok,
        data: { streams: page.streams, segments },
        stdout: segments.map((segment) => segment.text ?? '').join(''),
        stderr: notes.length === 0 ? '' : `${notes.join('\n')}\n`,
    };
}

async function bundle<Io extends InputIo>(
    args: readonly string[],
    io: Io,
    boardFor: BoardFor<Io>
): Promise<CommandResult> {
    const { positionals, values } = parsed(args, 'bundle', '<id>', {
        source: { type: 'boolean' },
        output: { type: 'string', short: 'o' },
    });
    const output = values.output as string | undefined;
    if (output === undefined) throw new UsageError(`replay bundle needs -o FILE\n\n${USAGE}`);
    const bytes = await boardFor(io).downloadBundle(
        positionals[0] as string,
        values.source === true ? 'source' : 'replay'
    );
    // The file is written only once the whole body arrived: a refusal or a cut transfer leaves none.
    await writeFile(output, bytes);
    return { outcome: OUTCOME.ok, data: { file: output, bytes: bytes.length }, stdout: `${output}\n`, stderr: '' };
}

/** The five commands keyed by their two-word name; `wait` is the job wait `replay create --wait` hands the new id to. */
export function replayCommands<Io extends InputIo & { signal?: AbortSignal | undefined }>(
    boardFor: BoardFor<Io>,
    wait: Wait<Io>
) {
    return {
        'replay create': (args: readonly string[], io: Io) => create(args, io, boardFor, wait),
        'replay list': (args: readonly string[], io: Io) => list(args, io, boardFor),
        'replay show': (args: readonly string[], io: Io) => show(args, io, boardFor),
        'replay diff': (args: readonly string[], io: Io) => diff(args, io, boardFor),
        'replay bundle': (args: readonly string[], io: Io) => bundle(args, io, boardFor),
    };
}
