import { describe, expect, it } from 'vitest';
import {
    hasReadOnlyModelOperations,
    isReadOnlyModelOperation,
    READ_ONLY_MODEL_OPERATIONS,
} from '../src/read-only-model-operations.js';

describe('the model operations of a read-only run', () => {
    it('holds what the pinned CLIs were recorded doing, and the token count', () => {
        expect(READ_ONLY_MODEL_OPERATIONS).toEqual({
            anthropic: [
                { method: 'POST', path: '/v1/messages' },
                { method: 'POST', path: '/v1/messages/count_tokens' },
            ],
            'openai/anthropic': [
                { method: 'POST', path: '/messages' },
                { method: 'POST', path: '/messages/count_tokens' },
            ],
            'openai/custom': [{ method: 'POST', path: '/chat/completions' }],
            'openai/openai': [{ method: 'POST', path: '/responses' }],
            'openai/openrouter': [{ method: 'POST', path: '/chat/completions' }],
        });
    });

    it('allows every operation in the table and refuses the same path under another method', () => {
        for (const [route, operations] of Object.entries(READ_ONLY_MODEL_OPERATIONS)) {
            for (const { method, path } of operations) {
                expect([route, path, isReadOnlyModelOperation(route, method, path)]).toEqual([route, path, true]);
                for (const other of ['GET', 'DELETE', 'PUT', 'post']) {
                    expect(isReadOnlyModelOperation(route, other, path)).toBe(false);
                }
            }
        }
    });

    it('refuses every provider mutation and model listing', () => {
        const refused = [
            ['anthropic', 'POST', '/v1/files'],
            ['anthropic', 'POST', '/v1/messages/batches'],
            ['anthropic', 'DELETE', '/v1/files/file_1'],
            ['anthropic', 'GET', '/v1/models'],
            ['openai/openai', 'POST', '/files'],
            ['openai/openai', 'POST', '/batches'],
            ['openai/openai', 'GET', '/models'],
            ['openai/openai', 'POST', '/responses/resp_1/cancel'],
            ['openai/openai', 'POST', '/chat/completions'],
        ] as const;
        for (const [route, method, path] of refused) {
            expect([path, isReadOnlyModelOperation(route, method, path)]).toEqual([path, false]);
        }
    });

    it('matches the raw path exactly: an encoded, doubled or trailing slash is refused', () => {
        for (const path of [
            '/v1/messages/',
            '//v1/messages',
            '/v1//messages',
            '/v1%2Fmessages',
            '/v1/message%73',
            '/v1/../v1/messages',
            '/V1/messages',
            '/v1/messages?beta=true',
            '',
        ]) {
            expect([path, isReadOnlyModelOperation('anthropic', 'POST', path)]).toEqual([path, false]);
        }
    });

    it('has no row for an unlisted provider id, an inherited name included', () => {
        for (const route of ['openai/my-proxy', 'openai/', 'openai', 'toString', '__proto__', 'constructor']) {
            expect([route, hasReadOnlyModelOperations(route)]).toEqual([route, false]);
            expect(isReadOnlyModelOperation(route, 'POST', '/chat/completions')).toBe(false);
        }
        expect(hasReadOnlyModelOperations('openai/custom')).toBe(true);
    });
});
