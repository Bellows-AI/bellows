import type { ArtifactInput, ArtifactVerdict, ResultInput, ResultVerdict } from './board/board-artifact.js';
import { parseJsonObject } from './json-parse.js';

/**
 * The agent token's artifact route: `POST /artifact {key, name, mediaType, body, predecessorId?}` is a helper
 * (`factory-artifact`) handing a document to the board as an immutable version. The route answers what the board did:
 * 200 with the version, 409 when the attempt is gone, 423 while a stop is being settled (this publish alone is refused),
 * 422 with the board's own reason, 501 from a board with no such route. One status, one cause: the helper reads each as such. A board that gave no answer is a 502 the helper retries with the SAME key (the board returns the version the
 * first call wrote), never a verdict. The runner never holds the lease: the loop's relay asks under the attempt's own.
 *
 * `POST /result {schema, payload}` is the second verb of the same helper: the typed result of the request the run answers (205).
 * It answers the same statuses; a repeat replaces the earlier submission, so a lost answer is asked again, never decided.
 */

export const ARTIFACT_PATH = '/artifact';
export const RESULT_PATH = '/result';
/** A 256 KiB body may travel JSON-escaped, so the request is bounded far above it; the proxy and the relay cap hold the same. */
const BYTES_PER_KIB = 1024;
export const ARTIFACT_BODY_LIMIT = BYTES_PER_KIB * BYTES_PER_KIB;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const HTTP_LOCKED = 423;
const HTTP_BAD_GATEWAY = 502;
const HTTP_NOT_IMPLEMENTED = 501;
const HTTP_UNAVAILABLE = 503;
/** The same shapes as the board's own (`ARTIFACT_NAME_PATTERN`, the publish key); the board checks them again. */
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The longest schema name a result carries (`result_submission_schema_ck`). */
const MAX_SCHEMA_CHARS = 64;

/** What this process tells the helper when the board has no result route. */
export const RESULT_UNSUPPORTED_MESSAGE =
    'this board does not take results from a run (an older board, or an upgrade in progress)';

/** What this process tells the helper when the board has no artifact route. */
export const ARTIFACT_UNSUPPORTED_MESSAGE =
    'this board does not take artifacts from a run (an older board, or an upgrade in progress)';

/** The loop's end of the route: asks the board under the attempt's lease. Rejects when the board gave no answer. */
export interface ArtifactRelay {
    publish(input: ArtifactInput): Promise<ArtifactVerdict | 'gone'>;
    submitResult(input: ResultInput): Promise<ResultVerdict | 'gone'>;
}

/** The relay slot of one attempt; null until the loop attaches it. */
export interface ArtifactSlot {
    relay: ArtifactRelay | null;
}

export interface ArtifactAnswer {
    status: number;
    body: unknown;
}

const bad = (error: string): ArtifactAnswer => ({ status: HTTP_BAD_REQUEST, body: { error } });

/** The input a body carries, or the answer that refuses it. */
function inputOf(raw: string): ArtifactInput | ArtifactAnswer {
    const asked = parseJsonObject(raw);
    const { key, name, mediaType, body, predecessorId } = asked ?? {};
    if (typeof key !== 'string' || !KEY.test(key)) return bad('invalid key');
    if (typeof name !== 'string' || !NAME.test(name)) return bad('invalid name');
    if (typeof mediaType !== 'string' || typeof body !== 'string') return bad('mediaType and body must be strings');
    if (predecessorId !== undefined && !(typeof predecessorId === 'string' && UUID.test(predecessorId))) {
        return bad('invalid predecessorId');
    }
    return { key, name, mediaType, body, ...(predecessorId === undefined ? {} : { predecessorId }) };
}

/** `POST /artifact`: validate the shape, ask the board once through the relay, answer its verdict. */
export async function serveArtifact(slot: ArtifactSlot, raw: string): Promise<ArtifactAnswer> {
    const input = inputOf(raw);
    if ('status' in input) return input;
    if (!slot.relay) return { status: HTTP_UNAVAILABLE, body: { error: 'no artifact relay yet' } };
    try {
        const verdict = await slot.relay.publish(input);
        if (verdict === 'gone' || verdict === undefined)
            return { status: HTTP_CONFLICT, body: { error: 'the attempt is gone' } };
        switch (verdict.kind) {
            case 'published':
                return { status: HTTP_OK, body: { version: verdict.version } };
            case 'refused':
                return { status: HTTP_UNPROCESSABLE, body: { error: verdict.message } };
            case 'stopping':
                return { status: HTTP_LOCKED, body: { error: 'the run is being stopped' } };
            case 'unsupported':
                return { status: HTTP_NOT_IMPLEMENTED, body: { error: ARTIFACT_UNSUPPORTED_MESSAGE } };
            default:
                return { status: HTTP_CONFLICT, body: { error: 'the attempt is gone' } };
        }
    } catch {
        return { status: HTTP_BAD_GATEWAY, body: { error: 'the board did not answer' } };
    }
}

/** The input a result body carries, or the answer that refuses it. */
function resultOf(raw: string): ResultInput | ArtifactAnswer {
    const { schema, payload } = parseJsonObject(raw) ?? {};
    if (typeof schema !== 'string' || schema === '' || schema.length > MAX_SCHEMA_CHARS) return bad('invalid schema');
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
        return bad('payload must be an object');
    return { schema, payload };
}

/** `POST /result`: validate the shape, ask the board once through the relay, answer its verdict. */
export async function serveResult(slot: ArtifactSlot, raw: string): Promise<ArtifactAnswer> {
    const input = resultOf(raw);
    if ('status' in input) return input;
    if (!slot.relay) return { status: HTTP_UNAVAILABLE, body: { error: 'no artifact relay yet' } };
    try {
        const verdict = await slot.relay.submitResult(input);
        if (verdict === 'gone' || verdict === undefined)
            return { status: HTTP_CONFLICT, body: { error: 'the attempt is gone' } };
        switch (verdict.kind) {
            case 'submitted':
                return { status: HTTP_OK, body: { submitted: true } };
            case 'refused':
                return { status: HTTP_UNPROCESSABLE, body: { error: verdict.message } };
            case 'stopping':
                return { status: HTTP_LOCKED, body: { error: 'the run is being stopped' } };
            case 'unsupported':
                return { status: HTTP_NOT_IMPLEMENTED, body: { error: RESULT_UNSUPPORTED_MESSAGE } };
            default:
                return { status: HTTP_CONFLICT, body: { error: 'the attempt is gone' } };
        }
    } catch {
        return { status: HTTP_BAD_GATEWAY, body: { error: 'the board did not answer' } };
    }
}
