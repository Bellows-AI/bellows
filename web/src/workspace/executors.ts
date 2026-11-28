import {
    CLAUDE_CODE,
    type ExecutorScope,
    type ExecutorType,
    OPENCODE,
    ORG_SCOPE,
    RUNNER_MANAGED_KEYS,
    USER_SCOPE,
} from '@factory-ai/core';
import { chipConnectionOf, type ChipConnection } from './model-catalog.js';

/**
 * The executor editor's pure half (issue 261): the name and JSON rules and the list merge the dialog uses.
 *
 * UX only — the server re-validates authoritatively. Exported as pure functions so the offline
 * suite can assert them, the way `pollDelay` is in api/useWorkspace.ts.
 */

/**
 * What each type's config actually does, in the words the dialog and the list show.
 *
 * The copy is contractual, not decorative (issue 183): claude-code configs are merged into the
 * runner's settings.json with `hooks`, `enabledPlugins` and `extraKnownMarketplaces` stripped
 * board-side (the baked hooks, and no plugin the image does not bake), and opencode configs
 * are merged over the runner's baked configuration with `permission` stripped board-side to
 * preserve the runner fence (see docs/workspace.md). The `Record` shape is the same exhaustiveness
 * guard: a new EXECUTOR_TYPES entry cannot compile until it declares its own
 * truth.
 */
export const EXECUTOR_TYPE_META: Record<
    ExecutorType,
    { label: string; modelHelp: string; modelExample: string; configHelp: string }
> = {
    [CLAUDE_CODE]: {
        label: 'Claude Code',
        modelHelp: 'A Claude model id or an alias such as sonnet or opus.',
        modelExample: 'claude-sonnet-5-5',
        configHelp:
            'This JSON is merged into the runner settings.json. hooks, enabledPlugins and extraKnownMarketplaces are stripped to preserve the runner guard hook and plugin install; everything else — model, env, permissions.allow — applies, except that the baked telemetry env (CLAUDE_CODE_ENABLE_TELEMETRY, OTEL_*) always wins over anything set here.',
    },
    [OPENCODE]: {
        label: 'OpenCode',
        modelHelp: 'The provider id and the model id, separated by a slash.',
        modelExample: 'anthropic/claude-sonnet-5-5',
        configHelp:
            'Tasks using this executor run OpenCode. This object is merged over its baked configuration; model and provider settings apply, while permission rules are ignored to preserve the runner fence.',
    },
};

/** The human label for a row's stored type; the raw string falls through for an unknown wire value. */
export function executorTypeLabel(type: string): string {
    return EXECUTOR_TYPE_META[type as ExecutorType]?.label ?? type;
}

/** Half the 64 KiB body budget, so the serialized envelope cannot blow the server limit. */
export const MAX_CONFIG_BYTES = 32_768;

export type ValidExecutor = {
    name: string;
    type: ExecutorType;
    config: object;
    /** The default workflow's gate-repair round limit this executor launches tasks with. */
    gateFixRounds: number;
    /**
     * The runner class tasks on this executor run in, null for the deployment's default. Only an
     * organization profile names one; the org PUT is whole-entry, so every edit sends it back.
     */
    runnerClass: string | null;
    /** The provider connection the executor runs its model on: every write names one. */
    providerConnectionId: string;
};

/** A parsed configuration, or why it is not one — with the position when the engine reports it. */
export type ConfigParse =
    | { ok: true; value: Record<string, unknown> }
    | { ok: false; error: string; line?: number; column?: number };

const LINE_COLUMN = /line (\d+) column (\d+)/;
const POSITION = /at position (\d+)/;

/**
 * Where a `JSON.parse` failure happened, read out of the engine's message: V8's
 * `(line L column C)` or bare `at position N`, or Firefox's `at line L column C`. Safari reports no
 * position, and null says so rather than guessing one.
 */
export function locateJsonError(text: string, message: string): { line: number; column: number } | null {
    const lineColumn = LINE_COLUMN.exec(message);
    if (lineColumn) return { line: Number(lineColumn[1]), column: Number(lineColumn[2]) };
    const position = POSITION.exec(message);
    if (!position) return null;
    const lines = text.slice(0, Number(position[1])).split('\n');
    return { line: lines.length, column: lines.at(-1)!.length + 1 };
}

/** The engine's reason with its own position and echo of the text removed — the sentence says where. */
function jsonErrorReason(message: string): string {
    const reason = message
        .replace(/^JSON(\.parse:| Parse error:)\s*/, '')
        .replace(/,\s*".*" is not valid JSON$/s, '')
        .replace(/\s*\(line \d+ column \d+\)/, '')
        .replace(/\s*in JSON at position \d+/, '')
        .replace(/\s*at line \d+ column \d+ of the JSON data/, '')
        .trim();
    return reason.charAt(0).toUpperCase() + reason.slice(1);
}

/**
 * The configuration text as the object it saves: blank reads as `{}` — the inherited
 * configuration, so a name and an agent are enough to save — anything else must parse to an
 * object under the size limit. Parsed untrimmed so the engine's positions match the editor's lines.
 */
export function parseExecutorConfig(text: string): ConfigParse {
    const trimmed = text.trim();
    if (!trimmed) return { ok: true, value: {} };

    // Before the parse, on purpose: this runs on every keystroke, and an oversized paste should be
    // refused for its size, not parsed first and rejected after.
    if (new TextEncoder().encode(trimmed).length > MAX_CONFIG_BYTES) {
        return { ok: false, error: 'The configuration is too large (limit 32 KiB).' };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        const message = (e as Error).message;
        const at = locateJsonError(text, message);
        const reason = jsonErrorReason(message);
        return at
            ? { ok: false, error: `Not valid JSON at line ${at.line}, column ${at.column}: ${reason}`, ...at }
            : { ok: false, error: `Not valid JSON: ${reason}` };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, error: 'The configuration must be a JSON object, not a list or a single value.' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
}

/** The Format JSON action: the same object, two-space indented; null when the text does not parse. */
export function formatConfig(text: string): string | null {
    const parsed = parseExecutorConfig(text);
    return parsed.ok ? JSON.stringify(parsed.value, null, 2) : null;
}

/**
 * The guided Model control's one write into the configuration: every other key survives, in its
 * order — a spread keeps an existing key where it was — and null removes the key, which is what
 * "Use runner default" means.
 */
export function withModel(config: Record<string, unknown>, model: string | null): Record<string, unknown> {
    if (model !== null) return { ...config, model };
    const { model: _model, ...rest } = config;
    return rest;
}

/** The Claude Code runner's baked telemetry env, which wins over any value a config sets. */
const TELEMETRY_ENV_KEY = 'CLAUDE_CODE_ENABLE_TELEMETRY';
const OTEL_ENV_PREFIX = 'OTEL_';

/**
 * The settings in this configuration the runner will not honor: the board-stripped keys
 * (RUNNER_MANAGED_KEYS, the same list the claim strips) and, for Claude Code, the telemetry env
 * the image always overrides. Key paths only, never values — a config may carry credentials, and
 * this list is shown back to the member.
 */
export function runnerManagedSettings(type: ExecutorType, config: Record<string, unknown>): string[] {
    const found = RUNNER_MANAGED_KEYS[type].filter((key) => key in config);
    const env = config.env;
    if (type === CLAUDE_CODE && typeof env === 'object' && env !== null && !Array.isArray(env)) {
        for (const key of Object.keys(env)) {
            if (key === TELEMETRY_ENV_KEY || key.startsWith(OTEL_ENV_PREFIX)) found.push(`env.${key}`);
        }
    }
    return found;
}

/**
 * The Name field's own rules, duplicates included, so the dialog can say so beside the field
 * before Save. The row being edited may keep its name; `mergeExecutors` still refuses a clash at
 * save for anything that slips past.
 */
export function validateExecutorName(
    name: string,
    existing: readonly { name: string }[],
    editing: string | null
): string | null {
    const trimmed = name.trim();
    if (!trimmed) return 'Give the executor a name.';
    if (/[/\\]/.test(trimmed)) return 'The name cannot contain "/" or "\\".';
    if (/^[-.]/.test(trimmed)) return 'The name cannot start with "-" or ".".';
    if (existing.some((row) => row.name === trimmed && row.name !== editing)) {
        return `An executor named "${trimmed}" already exists.`;
    }
    return null;
}

/** The live announcement after a save closes the dialog. */
export function executorSavedMessage(name: string, isEdit: boolean): string {
    return isEdit ? `Saved changes to “${name}”.` : `Added executor “${name}”.`;
}

export type JsonTokenKind = 'key' | 'string' | 'number' | 'literal' | 'punct' | 'space' | 'invalid';

/**
 * One scanner step, sticky: whitespace, a string (unterminated ones included, up to the line end),
 * a number, a literal, punctuation, or a run of anything else — which is what makes the scan
 * lossless on text that is not JSON yet.
 */
const JSON_TOKEN =
    /(\s+)|("(?:[^"\\\n]|\\.)*"?)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)\b|([{}[\]:,])|([^\s"{}[\]:,]+)/y;

/**
 * The Advanced editor's highlighting: the text split into classified pieces that join back to
 * exactly the input. A string followed by `:` is a key.
 */
export function tokenizeJson(text: string): { kind: JsonTokenKind; text: string }[] {
    const tokens: { kind: JsonTokenKind; text: string }[] = [];
    const kinds: JsonTokenKind[] = ['space', 'string', 'number', 'literal', 'punct', 'invalid'];
    JSON_TOKEN.lastIndex = 0;
    while (JSON_TOKEN.lastIndex < text.length) {
        const match = JSON_TOKEN.exec(text)!;
        const group = match.findIndex((value, index) => index > 0 && value !== undefined);
        tokens.push({ kind: kinds[group - 1]!, text: match[0] });
    }
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i]!.kind !== 'string') continue;
        let next = i + 1;
        while (tokens[next]?.kind === 'space') next++;
        if (tokens[next]?.kind === 'punct' && tokens[next]!.text === ':') tokens[i]!.kind = 'key';
    }
    return tokens;
}

/**
 * One personal executor row as the API carries it — the config read returns `type` as the string
 * it stored, not the narrowed union, so the merge works on rows straight off the wire. No
 * `isDefault` since 391: the default is a per-member preference naming a scope, not a flag here.
 */
export type ExecutorRow = {
    /** The row's stable id, as the dialog's read returned it: sent back, a save updates this row instead of inferring it from the name. */
    id?: string;
    name: string;
    type: string;
    config: object;
    gateFixRounds: number;
    /** An organization profile's runner class; personal rows carry none. */
    runnerClass?: string | null;
    /** Carried back unchanged so a whole-list save never resumes a suspended row (issue 440). */
    suspended?: boolean;
    /** The provider connection the row selects (an id, never a key); null only on a row the provider migration suspended. */
    providerConnectionId?: string | null;
};

/**
 * Folds one dialog save back into the whole list the personal PUT takes.
 *
 * `existing` is the full list as the dialog opened it, configs included; `editing` is the name of
 * the row being edited, or null to append. The edited row is matched by its ORIGINAL name — a
 * rename changes what is saved under, not what is matched. A pure function, exported, so the
 * offline suite can assert the collision and stale-row rules the server would otherwise say
 * first.
 */
export function mergeExecutors(
    existing: readonly ExecutorRow[],
    editing: string | null,
    next: ValidExecutor
): { ok: true; value: ExecutorRow[] } | { ok: false; error: string } {
    const clash = existing.some((row) => row.name === next.name && row.name !== editing);
    if (clash) return { ok: false, error: `An executor named "${next.name}" already exists.` };

    if (editing === null) return { ok: true, value: [...existing, { ...next }] };

    const index = existing.findIndex((row) => row.name === editing);
    if (index === -1) {
        return { ok: false, error: `"${editing}" no longer exists — refresh and try again.` };
    }
    const value = existing.slice();
    // An edit changes what the row says, never whether it is suspended — a rename included.
    const { id, suspended } = existing[index]!;
    value[index] = { ...next, ...(id === undefined ? {} : { id }), ...(suspended ? { suspended: true } : {}) };
    return { ok: true, value };
}

/**
 * A composer's executor choice, scope-qualified (issue 391): a personal and an organization
 * profile may share a name, and the selection — the draft, the queue body, the stored default —
 * names BOTH, so the two rows stay distinguishable and a choice never silently switches scopes.
 */
export interface ExecutorChoice {
    name: string;
    scope: ExecutorScope;
}

/**
 * The scope-qualified identity a composer select values: `${scope}:${name}`. A name may hold any
 * character except the path separators, so `:` is a safe delimiter.
 */
export function executorChoiceId(choice: ExecutorChoice): string {
    return `${choice.scope}:${choice.name}`;
}

/** The choice behind a select value; null for anything that is not one — an old draft, a typo. */
export function executorChoiceOf(id: string): ExecutorChoice | null {
    if (id.startsWith(`${USER_SCOPE}:`)) return { scope: USER_SCOPE, name: id.slice(USER_SCOPE.length + 1) };
    if (id.startsWith(`${ORG_SCOPE}:`)) return { scope: ORG_SCOPE, name: id.slice(ORG_SCOPE.length + 1) };
    return null;
}

/** One row the composer's executor select offers, from either scope. */
export interface ComposerExecutorOption extends ExecutorChoice {
    type: string;
    /** The provider connection the profile selects, when the caller may see it; the Model chip lists its models. */
    connection?: ChipConnection;
}

/** A workspace row as the composer reads it: the profile and the connection fields its poll carries. */
type ComposerExecutorRow = { name: string; type: string; suspended?: boolean } & Parameters<typeof chipConnectionOf>[0];

/** The `connection` key only on a row that selects a visible one, so a profile without one reads as it always did. */
const connectionOf = (row: ComposerExecutorRow): { connection?: ChipConnection } => {
    const connection = chipConnectionOf(row);
    return connection === null ? {} : { connection };
};

/**
 * The composer's options, personal first then the organization's — the member's own rows where
 * they have always been, the team's below. The organization's list stands alone when the member
 * has configured nothing personal: that is the whole point of the shared scope.
 */
export function composerExecutorOptions(
    personal: readonly ComposerExecutorRow[],
    org: readonly ComposerExecutorRow[]
): ComposerExecutorOption[] {
    // A suspended profile (issue 440) is not offered: it cannot launch a run, and leaving it out is
    // what makes the draft's clamp reconcile a selection that was suspended underneath it.
    return [
        ...personal
            .filter((row) => !row.suspended)
            .map((row) => ({ scope: USER_SCOPE, name: row.name, type: row.type, ...connectionOf(row) })),
        ...org
            .filter((row) => !row.suspended)
            .map((row) => ({ scope: ORG_SCOPE, name: row.name, type: row.type, ...connectionOf(row) })),
    ];
}

/** Whether a draft's selection still exists in the answered lists — the clamp's test. */
export function selectionExists(options: readonly ExecutorChoice[], choice: ExecutorChoice): boolean {
    return options.some((option) => option.name === choice.name && option.scope === choice.scope);
}

/**
 * The member-facing copy for the executor surfaces, kept here rather than beside the components
 * that render it: this module is plain TypeScript with no React, so the e2e specs can import these
 * and assert what the DOM must say instead of holding their own copies of the sentences.
 */

/** The editor's actions (issue 261), here so the e2e specs assert the same strings the dialog renders. */
export const ADD_LABEL = 'Add executor';
export const SAVE_LABEL = 'Save changes';

export const MODEL_CUSTOM_LABEL = 'Custom model identifier';

export const ADVANCED_LABEL = 'Advanced configuration';
export const CONFIG_JSON_LABEL = 'Configuration JSON';
/** Valid JSON is not a tested configuration, and the help says so. */
export const CONFIG_TESTED_NOTE = 'Checked here as valid JSON; the runner first uses it when a task starts.';
export const FORMAT_JSON_LABEL = 'Format JSON';
/** The heading over `runnerManagedSettings`: those keys are present, and will not take effect. */
export const RUNNER_MANAGED_NOTE = 'The runner manages these settings, so they will not take effect:';

/** The runner class select (organization profiles only). */
export const RUNNER_CLASS_LABEL = 'Runner class';
export const RUNNER_CLASS_DEFAULT_LABEL = 'Deployment default';

/** A runner class as the board declares it: its name and whether its runners get a Docker daemon. */
export interface RunnerClassChoice {
    name: string;
    /** Null for a class the profile names but the board no longer declares. */
    docker: boolean | null;
}

/** One class option's text, saying whether the class has Docker. */
export function runnerClassOptionLabel(choice: RunnerClassChoice): string {
    if (choice.docker === null) return `${choice.name} — not declared on this deployment`;
    return `${choice.name} — ${choice.docker ? 'with Docker' : 'no Docker'}`;
}
