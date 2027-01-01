import { describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createAttemptOfGatewayToken } from '../src/db/attempt-of-gateway-token.js';

const TOKEN = `gwt_${'A'.repeat(43)}`;
const READ_ONLY_TOKEN = `gwt_ro_${'A'.repeat(43)}`;

const stubOf = (rows: unknown[]) => {
    const counter = { calls: 0 };
    const sql = ((..._args: unknown[]) => {
        counter.calls += 1;
        return Promise.resolve(rows);
    }) as unknown as Sql;
    return { sql, counter };
};

describe('attempt of gateway token', () => {
    it('refuses a malformed token without querying', async () => {
        const { sql, counter } = stubOf([]);
        const attemptOf = createAttemptOfGatewayToken({ sql });
        for (const bad of ['nope', '', 'A'.repeat(47)]) {
            expect(await attemptOf(bad)).toEqual({ ok: false, pending: false });
        }
        expect(counter.calls).toBe(0);
        expect(await attemptOf(TOKEN)).toEqual({ ok: false, pending: false });
        expect(counter.calls).toBe(1);
    });

    it('rejects when the lookup fails or answers a non-boolean flag', async () => {
        const failing = (() => Promise.reject(new Error('down'))) as unknown as Sql;
        await expect(createAttemptOfGatewayToken({ sql: failing })(TOKEN)).rejects.toThrow('down');
        const row = {
            org_id: 'o',
            job_id: 'j',
            root_job_id: 'j',
            repo: null,
            root_repo: null,
            execution_user_id: null,
            claim_seq: '1',
            review: false,
            agent: false,
            subtask: false,
            read_only_run: false,
            delegation: true,
            replay_scope: false,
            current: 't',
            running: true,
            live: true,
        };
        const { sql } = stubOf([row]);
        await expect(createAttemptOfGatewayToken({ sql })(TOKEN)).rejects.toThrow('non-boolean');
    });

    it('rejects a row that does not say whether an agent started the thread', async () => {
        const row = {
            claim_seq: '1',
            review: false,
            replay_scope: false,
            read_only_run: false,
            delegation: true,
            current: true,
            running: true,
            live: true,
        };
        await expect(createAttemptOfGatewayToken({ sql: stubOf([row]).sql })(TOKEN)).rejects.toThrow('non-boolean');
    });

    it('answers isReplay from the replay flag of the row', async () => {
        const liveRow = {
            org_id: 'o',
            job_id: 'j',
            root_job_id: 'j',
            repo: null,
            root_repo: null,
            execution_user_id: 'u',
            claim_seq: '1',
            review: false,
            agent: false,
            subtask: false,
            read_only_run: false,
            delegation: true,
            current: true,
            running: true,
            live: true,
        };
        const replaying = stubOf([{ ...liveRow, replay_scope: true }]);
        await expect(createAttemptOfGatewayToken({ sql: replaying.sql })(TOKEN)).resolves.toMatchObject({
            ok: true,
            isReplay: true,
        });
        const plain = stubOf([{ ...liveRow, replay_scope: false }]);
        await expect(createAttemptOfGatewayToken({ sql: plain.sql })(TOKEN)).resolves.toMatchObject({
            ok: true,
            isReplay: false,
        });
        const malformed = stubOf([{ ...liveRow, replay_scope: 't' }]);
        await expect(createAttemptOfGatewayToken({ sql: malformed.sql })(TOKEN)).rejects.toThrow('non-boolean');
    });

    it('answers readOnlyRun from the thread root, and throws on a missing or non-boolean flag', async () => {
        const row = {
            claim_seq: '1',
            review: false,
            agent: true,
            subtask: false,
            replay_scope: false,
            delegation: true,
            current: true,
            running: true,
            live: true,
        };
        const answer = (over: object) =>
            createAttemptOfGatewayToken({ sql: stubOf([{ ...row, ...over }]).sql })(READ_ONLY_TOKEN);
        await expect(answer({ read_only_run: true })).resolves.toMatchObject({ ok: true, readOnlyRun: true });
        await expect(answer({ read_only_run: false })).resolves.toMatchObject({ ok: true, readOnlyRun: false });
        for (const over of [{}, { read_only_run: null }, { read_only_run: 'read' }]) {
            await expect(answer(over)).rejects.toThrow('non-boolean');
        }
    });

    it('answers delegation from the organization, and a missing or non-boolean setting throws', async () => {
        const row = {
            claim_seq: '1',
            review: false,
            agent: false,
            subtask: false,
            replay_scope: false,
            read_only_run: false,
            current: true,
            running: true,
            live: true,
        };
        const answer = (over: object) => createAttemptOfGatewayToken({ sql: stubOf([{ ...row, ...over }]).sql })(TOKEN);
        await expect(answer({ delegation: true })).resolves.toMatchObject({ ok: true, delegation: true });
        await expect(answer({ delegation: false })).resolves.toMatchObject({ ok: true, delegation: false });
        for (const over of [{}, { delegation: null }, { delegation: 'off' }]) {
            await expect(answer(over)).rejects.toThrow('non-boolean');
        }
    });

    it('answers subtask from the thread root, and throws on a missing or non-boolean flag (204)', async () => {
        const row = {
            claim_seq: '1',
            review: false,
            agent: false,
            replay_scope: false,
            read_only_run: true,
            delegation: true,
            current: true,
            running: true,
            live: true,
        };
        const answer = (over: object) => createAttemptOfGatewayToken({ sql: stubOf([{ ...row, ...over }]).sql })(TOKEN);
        await expect(answer({ subtask: true })).resolves.toMatchObject({ ok: true, subtask: true });
        await expect(answer({ subtask: false })).resolves.toMatchObject({ ok: true, subtask: false });
        for (const over of [{}, { subtask: null }, { subtask: 'yes' }]) {
            await expect(answer(over)).rejects.toThrow('non-boolean');
        }
    });
});
