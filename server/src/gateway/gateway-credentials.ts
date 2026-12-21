import type { IncomingHttpHeaders } from 'node:http';
import { GATEWAY_TOKEN_PATTERN } from '../db/gateway-token.js';
import { GATEWAY_TOKEN_HEADER } from './forward-rules.js';

const AUTHORIZATION = 'authorization';
const API_KEY = 'x-api-key';
const BEARER_OR_TOKEN = /^(?:bearer|token)\s+(\S+)$/i;
const BASIC = /^basic\s+(\S+)$/i;
export const REDACTED = '[redacted]';

const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

const basicText = (encoded: string | undefined): string | undefined =>
    encoded === undefined ? undefined : Buffer.from(encoded, 'base64').toString('utf8');

/** The password of a Basic credential: git sends the token there. */
const basicPassword = (encoded: string | undefined): string | undefined => {
    const text = basicText(encoded);
    return text === undefined ? undefined : text.slice(text.indexOf(':') + 1);
};

/** The gateway token a request carries, or null. Order: the custom header, Bearer or `token`, Basic password, `x-api-key`. */
export function gatewayTokenOf(headers: IncomingHttpHeaders): string | null {
    const authorization = first(headers[AUTHORIZATION]) ?? '';
    const candidates = [
        first(headers[GATEWAY_TOKEN_HEADER]),
        BEARER_OR_TOKEN.exec(authorization)?.[1],
        basicPassword(BASIC.exec(authorization)?.[1]),
        first(headers[API_KEY]),
    ];
    return candidates.find((c): c is string => c !== undefined && GATEWAY_TOKEN_PATTERN.test(c)) ?? null;
}

/** Every value a call carried as a credential: each header value, the part after `Scheme `, and a Basic value decoded. */
export function credentialValues(headers: Record<string, string>): string[] {
    const values = new Set<string>();
    for (const value of Object.values(headers)) {
        values.add(value);
        const space = value.indexOf(' ');
        if (space > 0) values.add(value.slice(space + 1));
        const decoded = basicText(BASIC.exec(value)?.[1]);
        if (decoded !== undefined) {
            values.add(decoded);
            values.add(basicPassword(BASIC.exec(value)?.[1]) ?? decoded);
        }
    }
    return [...values].filter((v) => v.length > 0);
}

/** Replaces every secret in `text` with `[redacted]`, the longest first. */
export const scrubSecrets = (text: string, secrets: readonly string[]): string =>
    [...secrets].sort((a, b) => b.length - a.length).reduce((acc, secret) => acc.split(secret).join(REDACTED), text);
