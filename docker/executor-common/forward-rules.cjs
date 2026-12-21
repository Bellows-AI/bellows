'use strict';
/**
 * What the relays let cross to the gateway: the request headers they drop, whether a path climbs out of its route,
 * and whether two URLs share an origin. The relays' copy of `server/src/gateway/forward-rules.ts` (the container
 * images import nothing from the server): keep the two in step. Never compare a URL by prefix or substring —
 * `driver/test/relay-origin-scan.test.ts` fails on it.
 */

const TOKEN_HEADER = 'x-factory-gateway-token';
const MAX_DECODES = 3;
const CLIMB_SEGMENT = '..';

/** Request headers that never cross: the connection's own and every credential a client could present. */
const REQUEST_DROPPED = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'host', 'content-length', 'authorization', 'x-api-key', 'cookie', TOKEN_HEADER,
]);

/** The headers of a request without the dropped ones, matched in any case. */
function forwardedHeaders(headers) {
    const out = {};
    for (const [name, value] of Object.entries(headers)) if (!REQUEST_DROPPED.has(name.toLowerCase())) out[name] = value;
    return out;
}

/** True when any segment of the path, decoded until it stops changing, is `..` or the path is not valid encoding. */
function climbs(url) {
    let current = url.split(/[?#]/, 1)[0];
    for (let pass = 0; pass <= MAX_DECODES; pass++) {
        if (current.split(/[\\/]/).includes(CLIMB_SEGMENT)) return true;
        let next;
        try {
            next = decodeURIComponent(current);
        } catch {
            return true;
        }
        if (next === current) return false;
        current = next;
    }
    return false;
}

/** True when both URLs parse and share protocol, host and effective port; a URL that does not parse is never the same. */
function sameOrigin(a, b) {
    try {
        const left = new URL(a);
        return left.origin !== 'null' && left.origin === new URL(b).origin;
    } catch {
        return false;
    }
}

module.exports = { TOKEN_HEADER, REQUEST_DROPPED, forwardedHeaders, climbs, sameOrigin };
