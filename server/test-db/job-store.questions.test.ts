import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import {
    QUESTIONS_PER_ATTEMPT,
    REPLAY_QUESTION_ANSWER,
    openQuestionsBelow,
    questionMethods,
} from '../src/db/jobs/job-store-questions.js';
import type { AskedQuestion } from '../src/db/jobs/job-store-questions.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { expireLease } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        questionMethods,
        readMethods,
        runControlMethods,
        threadActionMethods,
        titleMethods,
        workerMethods
    );
type JobSlices = ReturnType<typeof jobStoreOf>;

/** The agent's questions (050) against a real database. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const LEASE_SECONDS = 300;
const ANSWERER = testUser('answerer');
const CONCURRENT_ANSWERS = 10;
const QUESTION_TEXT = 'Which database?';
const START = '1111111111111111111111111111111111111111';
const ANSWERS = { [QUESTION_TEXT]: 'Postgres' };

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [ANSWERER], max: 12 });

let sql: Sql;
let store: JobSlices;
let otherOrgStore: JobSlices;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
    otherOrgStore = jobStoreOf({ sql, orgId: OTHER_ORG });
});

const asked = (text = QUESTION_TEXT): AskedQuestion[] => [
    { question: text, header: 'Pick', multiSelect: false, options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
];

/** A running job under a live lease — the only state a question can be asked in. */
async function running(): Promise<{ id: string; claim: Claim }> {
    const ref = await store.create('ask me things', null, { repo: null, executor: null });
    if (typeof ref === 'string') throw new Error(`create refused: ${ref}`);
    const claim = (await store.claim('w1', LEASE_SECONDS)) as Claim;
    expect(claim.id).toBe(ref.id);
    return { id: ref.id, claim };
}

/** A running replay under a live lease: `running()` with the root marked before the claim. */
async function runningReplay(): Promise<{ id: string; claim: Claim }> {
    const ref = await store.create('ask me things', null, { repo: null, executor: null });
    if (typeof ref === 'string') throw new Error(`create refused: ${ref}`);
    await sql`update job set is_replay = true where id = ${ref.id}`;
    const claim = (await store.claim('w1', LEASE_SECONDS)) as Claim;
    expect(claim.id).toBe(ref.id);
    return { id: ref.id, claim };
}

const ask = (id: string, token: string, questionId: string, questions = asked()) =>
    store.askQuestion(id, token, { questionId, questions });

const stateOf = async (id: string, questionId: string) =>
    (
        await sql<
            { state: string }[]
        >`select state from job_question where job_id = ${id} and question_id = ${questionId}`
    )[0]?.state;

describe.skipIf(!enabled)('job questions — database', () => {
    it('stores a pending question and reads it back on the thread and the job', async () => {
        const { id, claim } = await running();

        const result = await ask(id, claim.leaseToken, 'toolu_1');

        expect(result).toMatchObject({ result: 'created', question: { id: 'toolu_1', attempt: 1, status: 'pending' } });
        const [job] = (await store.thread(id))!;
        expect(job!.questions).toEqual([
            expect.objectContaining({
                id: 'toolu_1',
                attempt: 1,
                questions: asked(),
                status: 'pending',
                answerable: true,
                answers: null,
                answeredBy: null,
                answeredAt: null,
            }),
        ]);
        expect((await store.get(id))!.questions).toHaveLength(1);
    });

    it('is idempotent on (job, questionId) and capped at 5 per attempt', async () => {
        const { id, claim } = await running();

        const first = await ask(id, claim.leaseToken, 'toolu_1');
        const again = await ask(id, claim.leaseToken, 'toolu_1', asked('A different text?'));
        expect(first.result).toBe('created');
        expect(again).toMatchObject({ result: 'existing', question: { questions: asked() } });

        for (let n = 2; n <= QUESTIONS_PER_ATTEMPT; n++) {
            expect((await ask(id, claim.leaseToken, `toolu_${n}`)).result).toBe('created');
        }
        expect(await ask(id, claim.leaseToken, 'toolu_6')).toEqual({ result: 'limit' });
        // A repeat of a stored one still answers after the cap — idempotence beats the limit.
        expect((await ask(id, claim.leaseToken, 'toolu_1')).result).toBe('existing');
        expect((await store.get(id))!.questions).toHaveLength(QUESTIONS_PER_ATTEMPT);
    });

    it('gives the takeover of an expired lease its own cap, though it spends no attempt', async () => {
        const { id, claim } = await running();
        for (let n = 1; n <= QUESTIONS_PER_ATTEMPT; n++) {
            expect((await ask(id, claim.leaseToken, `toolu_${n}`)).result).toBe('created');
        }

        await expireLease(sql, id);
        const takeover = (await store.claim('w2', LEASE_SECONDS)) as Claim;

        expect(takeover).toMatchObject({ id, attempts: claim.attempts, claimSeq: claim.claimSeq + 1 });
        expect(await ask(id, takeover.leaseToken, 'mine')).toMatchObject({ result: 'created' });
    });

    it('cannot overshoot the cap when asks race', async () => {
        const { id, claim } = await running();

        const results = await Promise.all(
            Array.from({ length: CONCURRENT_ANSWERS }, (_, n) => ask(id, claim.leaseToken, `toolu_${n}`))
        );

        expect(results.filter((r) => r.result === 'created')).toHaveLength(QUESTIONS_PER_ATTEMPT);
        expect(results.filter((r) => r.result === 'limit')).toHaveLength(CONCURRENT_ANSWERS - QUESTIONS_PER_ATTEMPT);
    });

    it('lands an answer exactly once when 10 concurrent answers race', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');

        const results = await Promise.all(
            Array.from({ length: CONCURRENT_ANSWERS }, () => store.answerQuestion(id, 'toolu_1', ANSWERS, ANSWERER.id))
        );

        expect(results.filter((r) => r.result === 'ok')).toHaveLength(1);
        const losers = results.filter((r) => r.result !== 'ok');
        expect(losers).toHaveLength(CONCURRENT_ANSWERS - 1);
        for (const loser of losers) expect(loser).toMatchObject({ result: 'refused', reason: 'answered' });
        const [question] = (await store.get(id))!.questions;
        expect(question).toMatchObject({
            status: 'answered',
            answerable: false,
            answers: ANSWERS,
            answeredBy: { id: ANSWERER.id, login: ANSWERER.login },
        });
        expect(question!.answeredAt).not.toBeNull();
    });

    it('carries the stored answer and answerer on the second answer’s refusal', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');
        await store.answerQuestion(id, 'toolu_1', ANSWERS, ANSWERER.id);

        const second = await store.answerQuestion(id, 'toolu_1', { [QUESTION_TEXT]: 'SQLite' }, null);

        expect(second).toMatchObject({
            result: 'refused',
            reason: 'answered',
            question: { answers: ANSWERS, answeredBy: { id: ANSWERER.id } },
        });
    });

    it('refuses an answer whose key set is not the stored question texts', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');

        for (const answers of [{}, { 'Another?': 'x' }, { ...ANSWERS, 'Extra?': 'x' }]) {
            expect(await store.answerQuestion(id, 'toolu_1', answers, null)).toMatchObject({ result: 'invalid' });
        }
        expect(await stateOf(id, 'toolu_1')).toBe('pending');
    });

    it('answers unknown for a missing question and for another org’s job', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');

        expect(await store.answerQuestion(id, 'toolu_nope', ANSWERS, null)).toEqual({ result: 'unknown' });
        expect(await otherOrgStore.answerQuestion(id, 'toolu_1', ANSWERS, null)).toEqual({ result: 'unknown' });
        expect(await stateOf(id, 'toolu_1')).toBe('pending');
    });

    // The question is answerable only while the attempt that asked it is the live, unstopped run.
    it.each<{ name: string; close: (id: string, claim: Claim) => Promise<void> }>([
        {
            name: 'to a question of an older attempt after a reclaim',
            close: async (id, claim) => {
                await expireLease(sql, id);
                const second = (await store.claim('w2', LEASE_SECONDS)) as Claim;
                expect(second.leaseToken).not.toBe(claim.leaseToken);
            },
        },
        {
            name: 'after a stop request',
            close: async (id) => {
                expect(await store.stop(id, null)).toMatchObject({ result: 'requested' });
            },
        },
        {
            name: 'once the run has ended',
            close: async (id, claim) => {
                await store.complete(id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: '' });
            },
        },
    ])('refuses an answer $name (question_closed)', async ({ close }) => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');
        await close(id, claim);

        expect(await store.answerQuestion(id, 'toolu_1', ANSWERS, null)).toEqual({
            result: 'refused',
            reason: 'closed',
        });
        expect(await stateOf(id, 'toolu_1')).toBe('pending');
    });

    it('derives closed on read and never writes it', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');
        await expireLease(sql, id);
        await store.claim('w2', LEASE_SECONDS);

        const [question] = (await store.get(id))!.questions;

        expect(question).toMatchObject({ status: 'closed', answerable: false });
        expect(await stateOf(id, 'toolu_1')).toBe('pending');
    });

    it('hands the heartbeat the answered questions of its own attempt, not another attempt’s', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_old');
        await ask(id, claim.leaseToken, 'toolu_pending');
        await store.answerQuestion(id, 'toolu_old', ANSWERS, null);
        expect((await store.heartbeat(id, claim.leaseToken, LEASE_SECONDS)).answeredQuestions).toEqual([
            { questionId: 'toolu_old', answers: ANSWERS },
        ]);

        await expireLease(sql, id);
        const second = (await store.claim('w2', LEASE_SECONDS)) as Claim;
        await ask(id, second.leaseToken, 'toolu_new');
        await store.answerQuestion(id, 'toolu_new', { [QUESTION_TEXT]: 'SQLite' }, null);

        // The takeover keeps the attempt, so the answer given under the replaced lease rides along.
        const beat = await store.heartbeat(id, second.leaseToken, LEASE_SECONDS);
        expect(beat.answeredQuestions).toEqual([
            { questionId: 'toolu_old', answers: ANSWERS },
            { questionId: 'toolu_new', answers: { [QUESTION_TEXT]: 'SQLite' } },
        ]);
        expect(await store.heartbeat(id, claim.leaseToken, LEASE_SECONDS)).toMatchObject({
            result: 'lost',
            answeredQuestions: [],
        });

        // A retry is a new attempt and a new session: the earlier attempt's answers stay behind.
        await sql`update job set attempts = attempts + 1 where id = ${id}`;
        expect((await store.heartbeat(id, second.leaseToken, LEASE_SECONDS)).answeredQuestions).toEqual([]);
    });

    it('rebinds a pending question to the claim that takes over and re-asks it, so it is answerable', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');
        await expireLease(sql, id);
        const second = (await store.claim('w2', LEASE_SECONDS)) as Claim;

        const again = await ask(id, second.leaseToken, 'toolu_1');

        expect(again).toMatchObject({ result: 'existing', question: { status: 'pending', answerable: true } });
        expect(await store.answerQuestion(id, 'toolu_1', ANSWERS, null)).toMatchObject({ result: 'ok' });
        expect((await store.heartbeat(id, second.leaseToken, LEASE_SECONDS)).answeredQuestions).toEqual([
            { questionId: 'toolu_1', answers: ANSWERS },
        ]);
    });

    it('rebinds a question re-asked after a hand-back and claim, and leaves an already answered one alone', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_pending');
        await ask(id, claim.leaseToken, 'toolu_done');
        await store.answerQuestion(id, 'toolu_done', ANSWERS, null);
        await store.interrupt(id, claim.leaseToken, { reason: 'drained', release: true });
        const second = (await store.claim('w2', LEASE_SECONDS)) as Claim;
        expect(second.id).toBe(id);

        expect(await ask(id, second.leaseToken, 'toolu_pending')).toMatchObject({
            question: { answerable: true },
        });
        expect(await ask(id, second.leaseToken, 'toolu_done')).toMatchObject({ question: { status: 'answered' } });
        expect((await store.heartbeat(id, second.leaseToken, LEASE_SECONDS)).answeredQuestions).toEqual([
            { questionId: 'toolu_done', answers: ANSWERS },
        ]);
    });

    it('does not rebind a question of an earlier attempt: it stays closed', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');
        await expireLease(sql, id);
        const second = (await store.claim('w2', LEASE_SECONDS)) as Claim;
        await sql`update job set attempts = attempts + 1 where id = ${id}`;

        expect(await ask(id, second.leaseToken, 'toolu_1')).toMatchObject({ question: { status: 'closed' } });
    });

    it('lists every question of the thread on its own run, oldest first', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_b');
        await ask(id, claim.leaseToken, 'toolu_a');

        const [job] = (await store.thread(id))!;

        expect(job!.questions.map((q) => q.id)).toEqual(['toolu_b', 'toolu_a']);
    });

    it('flags needsAnswer on the task summary while a question is answerable, and clears it after', async () => {
        const { id, claim } = await running();
        const tasks = async () =>
            (await store.listTasks({ state: 'attention', sort: 'newest', limit: 10 })).page.items.find(
                (task) => task.id === id
            );
        expect((await tasks())!.needsAnswer).toBe(false);

        await ask(id, claim.leaseToken, 'toolu_1');
        expect((await tasks())!.needsAnswer).toBe(true);

        await store.answerQuestion(id, 'toolu_1', ANSWERS, null);
        expect((await tasks())!.needsAnswer).toBe(false);
    });

    it('does not flag needsAnswer for a closed question', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');
        await expireLease(sql, id);
        await store.claim('w2', LEASE_SECONDS);

        const page = (await store.listTasks({ state: 'attention', sort: 'newest', limit: 10 })).page;

        expect(page.items.find((task) => task.id === id)!.needsAnswer).toBe(false);
    });

    it('deletes the questions with the thread', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');
        await store.complete(id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: '' });

        await store.removeThread(id, null);

        const rows = await sql`select 1 from job_question where job_id = ${id}`;
        expect(rows).toHaveLength(0);
    });
});

describe.skipIf(!enabled)('a replay question — database', () => {
    it('answers a replay question at once and hands the answer to the heartbeat', async () => {
        const { id, claim } = await runningReplay();
        const result = await ask(id, claim.leaseToken, 'toolu_r1');
        expect(result).toMatchObject({
            result: 'created',
            question: {
                status: 'answered',
                answerable: false,
                answeredBy: null,
                answers: { [QUESTION_TEXT]: REPLAY_QUESTION_ANSWER },
            },
        });
        expect((await store.heartbeat(id, claim.leaseToken, LEASE_SECONDS)).answeredQuestions).toEqual([
            { questionId: 'toolu_r1', answers: { [QUESTION_TEXT]: REPLAY_QUESTION_ANSWER } },
        ]);
        expect(
            (
                await sql<
                    { n: number }[]
                >`select count(*)::int as n from notification_event where question_id = 'toolu_r1'`
            )[0]!.n
        ).toBe(0);
    });

    it('answers a re-asked replay question with the stored answer', async () => {
        const { id, claim } = await runningReplay();
        await ask(id, claim.leaseToken, 'toolu_r2');
        expect(await ask(id, claim.leaseToken, 'toolu_r2')).toMatchObject({
            result: 'existing',
            question: { status: 'answered', answers: { [QUESTION_TEXT]: REPLAY_QUESTION_ANSWER } },
        });
    });

    describe('the questions below a task', () => {
        let family: JobSlices;
        beforeAll(() => {
            family = jobStoreOf({ sql, orgId: ORG, orchestration: { maxDepth: 3, maxChildren: 10 } });
        });
        const below = async (root: string) => (await openQuestionsBelow(sql, ORG, root, 50)).items;

        it('open ones only, at any depth, not its own; closed by a takeover, back when the run asks again', async () => {
            const top = (await family.create('coordinate', null, { repo: null, executor: null })) as { id: string };
            const topRun = (await family.claim('w-top', LEASE_SECONDS)) as Claim;
            await family.askQuestion(top.id, topRun.leaseToken, { questionId: 'own', questions: asked('Its own?') });
            const child = (await family.create('child', null, {
                repo: null,
                executor: null,
                orchestratorRootJobId: top.id,
                callerClaim: { jobId: top.id, claimSeq: topRun.claimSeq },
            })) as { id: string };
            const childRun = (await family.claim('w-child', LEASE_SECONDS)) as Claim;
            const grandchild = (await family.create('grandchild', null, {
                repo: null,
                executor: null,
                orchestratorRootJobId: child.id,
                callerClaim: { jobId: child.id, claimSeq: childRun.claimSeq },
            })) as { id: string };
            const grandchildRun = (await family.claim('w-grand', LEASE_SECONDS)) as Claim;
            await family.askQuestion(child.id, childRun.leaseToken, { questionId: 'mid', questions: asked('Middle?') });
            await family.askQuestion(grandchild.id, grandchildRun.leaseToken, {
                questionId: 'deep',
                questions: asked('Deep?'),
            });

            const items = await below(top.id);
            expect(items.map((item) => [item.taskId, item.question.id])).toEqual([
                [child.id, 'mid'],
                [grandchild.id, 'deep'],
            ]);
            expect(items[0]).toMatchObject({ jobId: child.id, question: { status: 'pending', answerable: true } });
            expect((await below(child.id)).map((item) => item.question.id)).toEqual(['deep']);

            // A takeover changes the lease: the question is closed, so it is no longer listed.
            await expireLease(sql, grandchild.id);
            const takeover = (await family.claim('w-grand-2', LEASE_SECONDS)) as Claim;
            expect(takeover.id).toBe(grandchild.id);
            expect((await below(top.id)).map((item) => item.question.id)).toEqual(['mid']);
            // Back when the run asks again under its new lease.
            await family.askQuestion(grandchild.id, takeover.leaseToken, {
                questionId: 'deep-2',
                questions: asked('Deep?'),
            });
            expect((await below(top.id)).map((item) => item.question.id)).toEqual(['mid', 'deep-2']);
            expect(await openQuestionsBelow(sql, ORG, top.id, 1)).toMatchObject({
                total: 2,
                items: [{ question: { id: 'mid' } }],
            });
        });
    });

    describe('a task answers a question of the task below it', () => {
        let family: JobSlices;
        beforeAll(() => {
            family = jobStoreOf({ sql, orgId: ORG, orchestration: { maxDepth: 2, maxChildren: 10 } });
        });

        /** A running coordinator, and a running task it started that has asked `toolu_1`. */
        async function asking() {
            const parentRef = await family.create('coordinate', null, { repo: null, executor: null });
            const parentRun = (await family.claim('w-parent', LEASE_SECONDS)) as Claim;
            expect(parentRun.id).toBe(parentRef.id);
            const callerClaim = { jobId: parentRef.id, claimSeq: parentRun.claimSeq };
            const childRef = await family.create('ask me things', null, {
                repo: null,
                executor: null,
                orchestratorRootJobId: parentRef.id,
                callerClaim,
            });
            const child = (await family.claim('w-child', LEASE_SECONDS)) as Claim;
            expect(child.id).toBe(childRef.id);
            await family.askQuestion(child.id, child.leaseToken, { questionId: 'toolu_1', questions: asked() });
            return { parent: parentRef.id, parentRun, callerClaim, child };
        }

        it('a task’s answer reaches the asking run’s heartbeat and names the task', async () => {
            const { parent, callerClaim, child } = await asking();

            const answered = await family.answerQuestion(child.id, 'toolu_1', ANSWERS, callerClaim);

            expect(answered).toMatchObject({
                result: 'ok',
                question: { status: 'answered', answeredBy: null, answeredByTask: { taskId: parent } },
            });
            const [row] = await sql<{ answered_by: string | null; answered_by_job_id: string | null }[]>`
                select answered_by, answered_by_job_id from job_question where job_id = ${child.id}
            `;
            expect(row).toEqual({ answered_by: null, answered_by_job_id: parent });
            expect((await family.heartbeat(child.id, child.leaseToken, LEASE_SECONDS)).answeredQuestions).toEqual([
                { questionId: 'toolu_1', answers: ANSWERS },
            ]);
            expect((await family.get(child.id))!.questions[0]).toMatchObject({ answeredByTask: { taskId: parent } });
        });

        it('an answer given by a follow-up run names the task’s root, and a task that is gone is still no person', async () => {
            const { parent, parentRun, callerClaim, child } = await asking();
            await family.complete(parent, parentRun.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
            const followUp = await family.createFollowUp(parent, 'answer them', null);
            if (typeof followUp === 'string') throw new Error(followUp);
            const second = (await family.claim('w-follow-up', LEASE_SECONDS)) as Claim;
            expect(second.id).toBe(followUp.id);
            expect(callerClaim.jobId).toBe(parent);

            const answered = await family.answerQuestion(child.id, 'toolu_1', ANSWERS, {
                jobId: second.id,
                claimSeq: second.claimSeq,
            });

            expect(answered).toMatchObject({ result: 'ok', question: { answeredByTask: { taskId: parent } } });
            expect((await family.get(child.id))!.questions[0]).toMatchObject({ answeredByTask: { taskId: parent } });
            // The answering run's row may be gone: still a task's answer, no person's, and the read does not fail.
            await sql`update job_question set answered_by_job_id = ${randomUUID()} where job_id = ${child.id}`;
            expect((await family.get(child.id))!.questions[0]).toMatchObject({
                answeredBy: null,
                answeredByTask: { taskId: null },
            });
        });

        it('a person and a task at once: one lands, the other is told which', async () => {
            const { parent, callerClaim, child } = await asking();

            const results = await Promise.all([
                family.answerQuestion(child.id, 'toolu_1', ANSWERS, ANSWERER.id),
                family.answerQuestion(child.id, 'toolu_1', { [QUESTION_TEXT]: 'SQLite' }, callerClaim),
            ]);

            expect(results.filter((r) => r.result === 'ok')).toHaveLength(1);
            const winner = results.find((r) => r.result === 'ok');
            const loser = results.find((r) => r.result !== 'ok');
            expect(loser).toMatchObject({ result: 'refused', reason: 'answered' });
            const kept = (winner as { question: { answers: unknown } }).question.answers;
            expect(loser).toMatchObject({ question: { answers: kept } });
            const attribution = (r: unknown) => {
                const q = (r as { question: { answeredBy: unknown; answeredByTask?: unknown } }).question;
                return { by: q.answeredBy === null ? null : 'person', task: q.answeredByTask ?? null };
            };
            expect(attribution(loser)).toEqual(attribution(winner));
            // The task wrote 'SQLite': when it won, the task is named, and when the person won, no task is.
            const taskWon = (kept as Record<string, string>)[QUESTION_TEXT] === 'SQLite';
            expect(attribution(winner).task).toEqual(taskWon ? { taskId: parent } : null);
        });

        it('a taken-over caller writes nothing', async () => {
            const { parent, callerClaim, child } = await asking();
            await expireLease(sql, parent);
            const takeover = (await family.claim('w-new', LEASE_SECONDS)) as Claim;
            expect(takeover).toMatchObject({ id: parent, claimSeq: callerClaim.claimSeq + 1 });

            await expect(family.answerQuestion(child.id, 'toolu_1', ANSWERS, callerClaim)).rejects.toMatchObject({
                name: 'CallerClaimError',
                retryable: false,
            });

            expect(await stateOf(child.id, 'toolu_1')).toBe('pending');
        });

        it('a question of a run that was asked to stop is refused', async () => {
            const { callerClaim, child } = await asking();
            expect(await family.stop(child.id, null)).toMatchObject({ result: 'requested' });

            expect(await family.answerQuestion(child.id, 'toolu_1', ANSWERS, callerClaim)).toEqual({
                result: 'refused',
                reason: 'closed',
            });

            expect(await stateOf(child.id, 'toolu_1')).toBe('pending');
        });
    });

    // A guard: it passed before the change and must keep passing.
    it('a person’s answer is recorded as before', async () => {
        const { id, claim } = await running();
        await ask(id, claim.leaseToken, 'toolu_1');

        expect(await store.answerQuestion(id, 'toolu_1', ANSWERS, ANSWERER.id)).toMatchObject({
            result: 'ok',
            question: { status: 'answered', answeredBy: { id: ANSWERER.id, login: ANSWERER.login } },
        });
        const [question] = (await store.get(id))!.questions;
        expect(question).toMatchObject({ answers: ANSWERS, answeredBy: { id: ANSWERER.id } });
        expect(question!.answeredByTask ?? null).toBeNull();
    });
});

/** A queued root; a replay carries the three columns `job_replay_ck` ties together. */
async function queuedRoot(replay: boolean): Promise<string> {
    const ref = await store.create('replay me', null, { repo: null, executor: null });
    if (typeof ref === 'string') throw new Error(`create refused: ${ref}`);
    if (replay) {
        await sql`update job set is_replay = true, replay_start_revision = ${START}, replay_start_exact = true where id = ${ref.id}`;
    }
    return ref.id;
}

describe.skipIf(!enabled)('the sealed replay claim — database', () => {
    it('seals a replay claim: publish false and no helper plans', async () => {
        await queuedRoot(true);
        const claim = (await store.claim('w1', LEASE_SECONDS)) as Claim;
        expect(claim).toMatchObject({ replayStartRevision: START, publish: false });
        expect(claim.helperPlans).toBeUndefined();
    });

    it('keeps the seal on the claim that takes the replay over', async () => {
        const id = await queuedRoot(true);
        await store.claim('w1', LEASE_SECONDS);
        await expireLease(sql, id);
        const claim = (await store.claim('w2', LEASE_SECONDS)) as Claim;
        expect(claim).toMatchObject({ id, replayStartRevision: START, publish: false });
        expect(claim.helperPlans).toBeUndefined();
    });

    it('leaves an ordinary claim unsealed', async () => {
        await queuedRoot(false);
        const claim = (await store.claim('w1', LEASE_SECONDS)) as Claim;
        expect('replayStartRevision' in claim).toBe(false);
        expect(claim.publish).toBeUndefined();
    });

    it('tells a replay agent that publishing is disabled', async () => {
        await queuedRoot(true);
        const claim = (await store.claim('w1', LEASE_SECONDS)) as Claim;
        expect(claim.masterPrompt).toContain('Factory publishing is disabled');
        expect(claim.masterPrompt).not.toContain('You may push the task branch');
        expect(claim.turnContext).not.toContain('publish/reuse PR');
    });
});
