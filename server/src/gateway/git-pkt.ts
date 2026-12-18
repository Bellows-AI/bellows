import { Transform } from 'node:stream';
import { ERROR_CODES } from '@factory-ai/core/contract';
import type { BodyGuard, GatewayRefusal } from './gateway-route.js';

/** The longest command list read from a push body; pack bytes follow it. */
export const MAX_COMMAND_BYTES = 65_536;
const HTTP_FORBIDDEN = 403;
const HTTP_BAD_REQUEST = 400;
const PKT_HEADER_BYTES = 4;
const HEX = 16;
const ZERO_ID = /^0+$/;
const PKT_LENGTH = /^[0-9a-f]{4}$/i;
const COMMAND = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (.+)$/;
/** The publish branch-name shape (`isBranchName` in driver/src/publish/publish-base.ts). */
const BRANCH = /^refs\/heads\/([A-Za-z0-9][A-Za-z0-9._/-]*)$/;

const refusal = (status: number, code: string, message: string): GatewayRefusal => ({
    refused: true,
    status,
    code,
    message,
});
const malformed = (message: string) => refusal(HTTP_BAD_REQUEST, ERROR_CODES.BAD_BODY, message);
const forbidden = (message: string) => refusal(HTTP_FORBIDDEN, ERROR_CODES.FORBIDDEN, message);

/** One command-list line: `'skip'` for a shallow line, `'ok'` for a branch create or update, else the refusal. */
function judgeCommand(line: string): GatewayRefusal | 'skip' | 'ok' {
    if (line.startsWith('shallow ')) return 'skip';
    if (line.startsWith('push-cert')) return forbidden('Push certificates are not supported.');
    const found = COMMAND.exec(line);
    if (!found) return malformed('The push command list is malformed.');
    const [, , newId = '', ref = ''] = found;
    if (ZERO_ID.test(newId)) return forbidden('A task may not delete a ref.');
    const branch = BRANCH.exec(ref)?.[1];
    if (branch === undefined || branch.includes('..')) return forbidden('A task may push branches (refs/heads/) only.');
    return 'ok';
}

interface Packet {
    /** Bytes the packet takes, header included; 0 for the flush packet. */
    length: number;
    line: string;
}

/** The pkt-line at `offset`: `'incomplete'` when more bytes are needed, a refusal when it is malformed. */
function packetAt(head: Buffer, offset: number): Packet | GatewayRefusal | 'incomplete' {
    if (head.length < offset + PKT_HEADER_BYTES) return 'incomplete';
    const header = head.subarray(offset, offset + PKT_HEADER_BYTES).toString('latin1');
    if (!PKT_LENGTH.test(header)) return malformed('The push body does not start with a command list.');
    const length = Number.parseInt(header, HEX);
    if (length === 0) return { length, line: '' };
    if (length < PKT_HEADER_BYTES) return malformed('The push command list is malformed.');
    if (head.length < offset + length) return 'incomplete';
    const line = head
        .subarray(offset + PKT_HEADER_BYTES, offset + length)
        .toString('latin1')
        .replace(/\n$/, '')
        .split('\0')[0] as string;
    return { length, line };
}

/** The verdict at the flush packet, `offset` bytes into the body, after `commands` commands. */
function judgeEnd(offset: number, commands: number): GatewayRefusal | null {
    if (offset + PKT_HEADER_BYTES > MAX_COMMAND_BYTES) return malformed('The push command list is too long.');
    return commands === 0 ? malformed('The push holds no command.') : null;
}

/**
 * Judges the head of a receive-pack body: `null` when every command creates or updates a branch, `'incomplete'`
 * when more bytes are needed, else the refusal. Reads pkt-lines up to the first flush packet.
 */
export function judgePushHead(head: Buffer): GatewayRefusal | 'incomplete' | null {
    let offset = 0;
    let commands = 0;
    for (;;) {
        const packet = packetAt(head, offset);
        if (packet === 'incomplete' || 'refused' in packet) return packet;
        if (packet.length === 0) return judgeEnd(offset, commands);
        offset += packet.length;
        const judged = judgeCommand(packet.line);
        if (judged === 'skip') continue;
        if (judged !== 'ok') return judged;
        commands += 1;
    }
}

/**
 * A body guard that holds the head of a receive-pack body until `judgePushHead` decides, then passes every byte on
 * unchanged. A refusal destroys the stream; `refusal()` tells the pipeline what to answer.
 */
export function pushGuard(): BodyGuard {
    let held: Buffer = Buffer.alloc(0);
    let decided = false;
    let verdict: GatewayRefusal | null = null;
    const stop = (stream: Transform, why: GatewayRefusal, done: (error?: Error | null) => void) => {
        verdict = why;
        done(new Error(why.message));
        stream.destroy();
    };
    const stream = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            if (decided) return done(null, chunk);
            held = Buffer.concat([held, chunk]);
            const judged = judgePushHead(held);
            if (judged === 'incomplete') {
                if (held.length <= MAX_COMMAND_BYTES) return done();
                return stop(this, malformed('The push command list is too long.'), done);
            }
            if (judged !== null) return stop(this, judged, done);
            decided = true;
            const out = held;
            held = Buffer.alloc(0);
            return done(null, out);
        },
        flush(done) {
            if (decided) return done();
            return stop(stream, malformed('The push body ended before its command list.'), done);
        },
    });
    return { stream, refusal: () => verdict };
}
