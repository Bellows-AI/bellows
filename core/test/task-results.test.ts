import { describe, expect, it } from 'vitest';
import {
    MAX_RESULT_ARTIFACTS,
    MAX_RESULT_BYTES,
    MAX_RESULT_SUMMARY_CHARS,
    validateResult,
} from '../src/task-results.js';

const ID = '22222222-2222-4222-8222-222222222222';

describe('validateResult: result/v1', () => {
    it('takes a summary alone, and returns it normalized with its size in bytes', () => {
        const checked = validateResult('result/v1', { summary: 'done' });
        expect(checked).toEqual({
            ok: true,
            payload: { summary: 'done' },
            bytes: JSON.stringify({ summary: 'done' }).length,
        });
    });

    it('takes artifact ids (lowercased, each once) and data', () => {
        const checked = validateResult('result/v1', {
            summary: 'two files need work',
            artifacts: [ID.toUpperCase(), ID],
            data: { files: ['a.ts', 'b.ts'] },
        });
        expect(checked).toMatchObject({
            ok: true,
            payload: { artifacts: [ID], data: { files: ['a.ts', 'b.ts'] } },
        });
    });

    it.each([
        ['another schema', ['plan-review/v1', { summary: 'x' }], 'unknown-schema'],
        ['an array', ['result/v1', []], 'not-object'],
        ['null', ['result/v1', null], 'not-object'],
        ['a field it does not have', ['result/v1', { summary: 'x', status: 'ok' }], 'unknown-field'],
        [
            'a verdict, which an answer does not carry',
            ['result/v1', { summary: 'x', verdict: 'approved' }],
            'unknown-field',
        ],
        ['no summary', ['result/v1', { data: {} }], 'bad-summary'],
        ['a blank summary', ['result/v1', { summary: '  ' }], 'bad-summary'],
        ['a summary over the cap', ['result/v1', { summary: 'x'.repeat(MAX_RESULT_SUMMARY_CHARS + 1) }], 'bad-summary'],
        ['an artifact that is no id', ['result/v1', { summary: 'x', artifacts: ['nope'] }], 'bad-artifacts'],
        [
            'too many artifacts',
            ['result/v1', { summary: 'x', artifacts: Array.from({ length: MAX_RESULT_ARTIFACTS + 1 }, () => ID) }],
            'bad-artifacts',
        ],
        ['data that is no object', ['result/v1', { summary: 'x', data: [1] }], 'bad-data'],
        [
            'more than the byte cap',
            ['result/v1', { summary: 'x', data: { t: 'y'.repeat(MAX_RESULT_BYTES) } }],
            'too-large',
        ],
    ] as const)('refuses %s, naming the reason', (_name, [schema, payload], reason) => {
        const checked = validateResult(schema, payload);
        expect(checked).toMatchObject({ ok: false, reason });
        expect((checked as { message: string }).message.length).toBeGreaterThan(0);
    });

    it.each([
        ['a NUL in the summary', { summary: 'a\u0000b' }],
        ['a NUL in a key of data', { summary: 'x', data: { 'k\u0000': 1 } }],
        ['a NUL deep in data', { summary: 'x', data: { a: [{ b: ['c\u0000'] }] } }],
        ['an unpaired high surrogate in the summary', { summary: 'a\uD800b' }],
        ['an unpaired low surrogate in data', { summary: 'x', data: { t: '\uDC00' } }],
    ])('refuses %s as text PostgreSQL cannot store, naming the reason', (_name, payload) => {
        expect(validateResult('result/v1', payload)).toMatchObject({ ok: false, reason: 'invalid-text' });
    });

    it('takes a valid surrogate pair and other control characters', () => {
        expect(validateResult('result/v1', { summary: 'ok 😀\t\n', data: { e: '\u0001' } })).toMatchObject({
            ok: true,
        });
    });

    it('checks the size before the text, and walks a long array without a call stack of its own', () => {
        const long = { summary: 'x', data: { list: new Array(400_000).fill(1) } };
        expect(validateResult('result/v1', long)).toMatchObject({ ok: false, reason: 'too-large' });
        // Within the size, a long array of text is still walked for text the database cannot store.
        const dense = { summary: 'x', data: { list: new Array(15_000).fill('a') } };
        expect(validateResult('result/v1', dense)).toMatchObject({ ok: true });
        expect(
            validateResult('result/v1', { ...dense, data: { list: [...dense.data.list, 'b\u0000'] } })
        ).toMatchObject({
            ok: false,
            reason: 'invalid-text',
        });
    });

    it('counts bytes, not characters', () => {
        const wide = 'é'.repeat(MAX_RESULT_BYTES / 2 - 5);
        expect(validateResult('result/v1', { summary: 'x', data: { t: wide } })).toMatchObject({
            ok: false,
            reason: 'too-large',
        });
    });
});
