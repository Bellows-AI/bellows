import { ERROR_CODES } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { ExecutorConfigRefusedError, OwnConfigStaleError } from '../src/db/executor-own-config.js';
import { lifecycleRefusal } from '../src/routes/executor-fields.js';

/**
 * How the store's save-time refusals answer over HTTP. The checks themselves (core/test/applied-executor-config.test.ts)
 * run in the store on newly written content only; their SQL is covered by
 * server/test-db/job-store.config-references.test.ts.
 */
describe('save-time config refusals', () => {
    it('a refused config answers 400 with its reason', () => {
        expect(lifecycleRefusal(new ExecutorConfigRefusedError('config for "main": only under "env"'))).toEqual({
            code: ERROR_CODES.BAD_BODY,
            message: 'config for "main": only under "env"',
            status: 400,
        });
    });

    it('a save that raced a connection change answers 409 EXECUTOR_CHANGED', () => {
        expect(lifecycleRefusal(new OwnConfigStaleError())).toMatchObject({
            code: ERROR_CODES.EXECUTOR_CHANGED,
            status: 409,
            message: expect.stringContaining('reload'),
        });
    });
});
