import { describe, expect, it } from 'vitest';
import { upstreamUrl } from '../src/gateway/gateway-route.js';
import { gatewayTokenOf } from '../src/gateway/gateway-credentials.js';

const GATEWAY_TEST_TOKEN = `gwt_${'B'.repeat(43)}`;
const basic = Buffer.from(`x-access-token:${GATEWAY_TEST_TOKEN}`).toString('base64');

describe('gateway credentials', () => {
    it('reads the gateway token from each carrier and ignores any other value', () => {
        expect(gatewayTokenOf({ 'x-factory-gateway-token': GATEWAY_TEST_TOKEN })).toBe(GATEWAY_TEST_TOKEN);
        expect(gatewayTokenOf({ authorization: `Bearer ${GATEWAY_TEST_TOKEN}` })).toBe(GATEWAY_TEST_TOKEN);
        expect(gatewayTokenOf({ authorization: `token ${GATEWAY_TEST_TOKEN}` })).toBe(GATEWAY_TEST_TOKEN);
        expect(gatewayTokenOf({ authorization: `Basic ${basic}` })).toBe(GATEWAY_TEST_TOKEN);
        expect(gatewayTokenOf({ 'x-api-key': GATEWAY_TEST_TOKEN })).toBe(GATEWAY_TEST_TOKEN);
        expect(gatewayTokenOf({ authorization: 'Bearer not-a-gateway-token' })).toBeNull();
        expect(gatewayTokenOf({ 'x-api-key': 'sk-ant-real' })).toBeNull();
        expect(gatewayTokenOf({})).toBeNull();
        const other = `gwt_${'C'.repeat(43)}`;
        expect(gatewayTokenOf({ 'x-api-key': other, authorization: `Bearer ${GATEWAY_TEST_TOKEN}` })).toBe(
            GATEWAY_TEST_TOKEN
        );
        expect(
            gatewayTokenOf({ 'x-factory-gateway-token': other, authorization: `Bearer ${GATEWAY_TEST_TOKEN}` })
        ).toBe(other);
    });

    it('keeps an upstream URL under its base and refuses a path that climbs out', () => {
        const base = 'https://api.example.test/v1';
        expect(upstreamUrl(base, { path: '/messages', query: 'a=1' })?.href).toBe(
            'https://api.example.test/v1/messages?a=1'
        );
        expect(upstreamUrl(base, { path: '', query: '' })?.href).toBe('https://api.example.test/v1');
        for (const path of ['/../admin', '/%2e%2e/admin', '/%252e%252e/admin', '/a\\b', 'messages']) {
            expect(upstreamUrl(base, { path, query: '' })).toBeNull();
        }
    });
});
