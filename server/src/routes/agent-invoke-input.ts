import { AGENT_DEDUPE_KEY_LIMIT, ERROR_CODES } from '@factory-ai/core/contract';
import { validateBaseBranchField } from './jobs/job-field-validation.js';

export interface InvokeBody {
    input: unknown;
    repo: string | null;
    baseBranch: string | null;
    dedupeKey: string | null;
    reply: unknown;
    sourceUrl: string | null;
    revision: string | null;
}
export type ParsedInvokeBody = { ok: true; value: InvokeBody } | { ok: false; code: string; message: string };

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const REPO_LIMIT = 200;
const SOURCE_URL_LIMIT = 300;
const FULL_SHA = /^[0-9a-f]{40}$/;
const fail = (code: string, message: string): ParsedInvokeBody => ({ ok: false, code, message });

const isBoundedText = (value: unknown, limit: number): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= limit;

const isDedupeKey = (key: unknown): key is string =>
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= AGENT_DEDUPE_KEY_LIMIT &&
    !CONTROL.test(key) &&
    !LONE_SURROGATE.test(key);

const isFullSha = (value: unknown): value is string => typeof value === 'string' && FULL_SHA.test(value);

/** An optional field: null when absent, undefined when it is not valid. */
const optional = (raw: unknown, valid: (value: unknown) => value is string): string | null | undefined =>
    raw === undefined || raw === null ? null : valid(raw) ? raw : undefined;

/** The seven fields an invoke body may carry; every other key (source, actor, executor, workflow, access, ...) is ignored. */
export function parseInvokeBody(fields: Record<string, unknown>): ParsedInvokeBody {
    const { input } = fields;
    if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
        return fail(ERROR_CODES.BAD_AGENT_INPUT, 'input must be an object');
    }
    const repo = fields.repo ?? null;
    if (repo !== null && !isBoundedText(repo, REPO_LIMIT)) {
        return fail(ERROR_CODES.BAD_REPO, 'repo must be a repository name (owner/name)');
    }
    const branch = validateBaseBranchField(fields.base_branch);
    if (!branch.ok) return fail(ERROR_CODES.BAD_BASE_BRANCH, branch.message);
    const key = fields.dedupe_key ?? null;
    if (key !== null && !isDedupeKey(key)) {
        return fail(
            ERROR_CODES.BAD_DEDUPE_KEY,
            `dedupe_key must be 1 to ${AGENT_DEDUPE_KEY_LIMIT} printable characters`
        );
    }
    const sourceUrl = optional(fields.source_url, (url) => isBoundedText(url, SOURCE_URL_LIMIT));
    if (sourceUrl === undefined) {
        return fail(ERROR_CODES.BAD_SOURCE_URL, `source_url must be a URL of at most ${SOURCE_URL_LIMIT} characters`);
    }
    const revision = optional(fields.revision, isFullSha);
    if (revision === undefined) {
        return fail(
            ERROR_CODES.BAD_REVISION,
            'revision must be a full commit SHA: 40 lowercase hexadecimal characters'
        );
    }
    return {
        ok: true,
        value: {
            input: input ?? null,
            repo,
            baseBranch: branch.value,
            dedupeKey: key,
            reply: fields.reply ?? null,
            sourceUrl,
            revision,
        },
    };
}
