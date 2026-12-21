import { describe, expect, it } from 'vitest';
import {
    forwardedRequestHeaders,
    forwardedResponseHeaders,
    safeRoutePath,
    sameOrigin,
} from '../src/gateway/forward-rules.js';
import { GATEWAY_ROUTE_IDS, type GatewayRouteId } from '../src/gateway/gateway-route.js';

const FORBIDDEN_REQUEST_HEADERS = [
    'cookie',
    'authorization',
    'x-api-key',
    'x-factory-gateway-token',
    'connection',
    'transfer-encoding',
    'x-forwarded-for',
    'proxy-authorization',
];
const REFUSED_PATHS = ['/a/../b', '/a/%2e%2e/b', '/a/%252e%252e/b', '/a/..%2fb', '/a\\b', '/a/%5cb', 'a/b', '/a/%zz'];
const GATEWAY = 'http://gateway:8081';
const LOOK_ALIKES = [
    'http://gateway:8081.evil.test',
    'http://gateway:80811',
    'http://gateway.evil.test:8081',
    'https://gateway:8081',
    'not a url',
];

describe('forward rules', () => {
    it.each(FORBIDDEN_REQUEST_HEADERS.flatMap((name) => GATEWAY_ROUTE_IDS.map((id) => [name, id] as const)))(
        'refuses every forbidden header, climbing path and look-alike origin: header %s on %s',
        (name, id) => {
            const out = forwardedRequestHeaders({ [name]: 'v', 'content-type': 'application/json' }, id);
            expect(Object.keys(out)).not.toContain(name);
            expect(out['content-type']).toBe('application/json');
        }
    );

    it.each(REFUSED_PATHS)('refuses the path %s', (path) => {
        expect(safeRoutePath(path)).toBe(false);
    });

    it('accepts an empty path and an ordinary one', () => {
        expect(safeRoutePath('')).toBe(true);
        expect(safeRoutePath('/v1/messages')).toBe(true);
        expect(safeRoutePath('/a/b..c/d.e')).toBe(true);
    });

    it.each(LOOK_ALIKES)('refuses the look-alike origin %s', (other) => {
        expect(sameOrigin(GATEWAY, other)).toBe(false);
        expect(sameOrigin(other, GATEWAY)).toBe(false);
    });

    it('matches the same origin whatever the path, and an explicit default port', () => {
        expect(sameOrigin(GATEWAY, `${GATEWAY}/x`)).toBe(true);
        expect(sameOrigin(new URL('http://gateway:80'), 'http://gateway/y')).toBe(true);
    });

    it('drops an unlisted header and passes a provider family header on each route', () => {
        for (const id of GATEWAY_ROUTE_IDS) {
            const out = forwardedRequestHeaders({ 'x-foo': '1', 'content-type': 'text/plain' }, id);
            expect(out['x-foo']).toBeUndefined();
            expect(out['content-type']).toBe('text/plain');
        }
        const passes = (id: GatewayRouteId, name: string) => forwardedRequestHeaders({ [name]: '1' }, id)[name] === '1';
        expect(passes('anthropic', 'anthropic-beta')).toBe(true);
        expect(passes('anthropic', 'x-stainless-os')).toBe(true);
        expect(passes('openai', 'openai-organization')).toBe(true);
        expect(passes('openai', 'x-stainless-os')).toBe(true);
        expect(passes('github', 'x-github-api-version')).toBe(true);
        expect(passes('git', 'git-protocol')).toBe(true);
        expect(passes('bellows', 'mcp-protocol-version')).toBe(true);
        expect(passes('bellows', 'anthropic-beta')).toBe(false);
        expect(passes('jira', 'anthropic-beta')).toBe(false);
        expect(passes('git', 'accept-encoding')).toBe(false);
    });

    it('joins a repeated header and strips credentials from a response', () => {
        expect(forwardedRequestHeaders({ 'x-github-feature': ['a', 'b'] }, 'github')).toEqual({
            'x-github-feature': 'a, b',
        });
        const response = new Headers({
            'content-type': 'x',
            'set-cookie': 'a=b',
            'x-own': 'k',
            'content-encoding': 'gzip',
        });
        expect(forwardedResponseHeaders(response, ['X-Own'])).toEqual({ 'content-type': 'x' });
    });
});
