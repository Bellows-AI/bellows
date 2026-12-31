/**
 * The agent's questions (050): the worker's report, the member's answer, the
 * heartbeat's delivery list and the thread reads' shape. Question text and answers are member
 * content: nothing here logs them.
 */

import type { Fragment, Sql, TransactionSql } from 'postgres';
import { exists, userRef } from './job-store-rows.js';
import type { JobStoreContext } from './job-store-context.js';
import type { UserRef } from '@factory-ai/core/contract';
import { onTarget, type TaskClaim } from './caller-claim.js';
import { subtreeRoots } from './job-store-orchestration.js';

/** An agent's questions and the member's answers. */
export interface JobQuestionStore {
    /**
     * Stores one question the agent asked (050), pending, for the attempt holding the
     * lease. Idempotent on `(job, questionId)` (`existing`, nothing changed); an attempt holds at
     * most `QUESTIONS_PER_ATTEMPT` rows (`limit`). The lease guard and the cap count serialize on
     * the job row, so concurrent asks cannot overshoot.
     */
    askQuestion(
        id: string,
        leaseToken: string,
        ask: { questionId: string; questions: AskedQuestion[] }
    ): Promise<AskQuestionResult>;

    /**
     * A member's answer: ONE conditional update (pending, job running under the asking attempt's
     * lease, no stop requested), so a retried or concurrent answer lands once. `answers` maps each
     * stored question text to a trimmed, non-empty answer; any other key set is `invalid`.
     *
     * `answeredBy`: a person's id, null for a person nobody recorded, or a task's claim (`onTarget`: its own claim, then the
     * asking task's root and run `nowait`). A task's answer records its run in `answered_by_job_id` and no person; a claim
     * that is not live throws `CallerClaimError` and writes nothing.
     */
    answerQuestion(
        id: string,
        questionId: string,
        answers: Record<string, string>,
        answeredBy: Answerer
    ): Promise<AnswerQuestionResult>;
}

/** Who answers: a person's id, null (no person recorded), or the claim of the task that answers. */
export type Answerer = string | null | TaskClaim;

/** How many question rows one claim may hold (074, keyed by `claim_seq`); the next ask is refused. */
export const QUESTIONS_PER_ATTEMPT = 5;

/** The answer a replay's question gets on arrival: no person is asked. */
export const REPLAY_QUESTION_ANSWER = 'No human is available in a replay; proceed on your best judgment.';

type Answers = Record<string, string>;

interface QuestionRow {
    job_id: string;
    question_id: string;
    attempt: number;
    questions: AskedQuestion[];
    state: 'pending' | 'answered' | 'expired';
    answers: Answers | null;
    asked_at: Date;
    answered_at: Date | null;
    answerable: boolean;
    answerer_id: string | null;
    answerer_login: string | null;
    answerer_name: string | null;
    answerer_avatar_url: string | null;
    answered_by_job_id: string | null;
    answered_by_root_job_id: string | null;
    work_asked_by: 'task' | 'person' | null;
}

/**
 * Whether a question is open: pending, its job running under the lease the question was asked under, no stop
 * requested. The one condition of the answer's update, of `answerable` on every read, and of the pass that tells the
 * task above. `q` is the `job_question` alias in the caller's FROM and `j` its `job` row.
 */
export const questionOpen = (sql: Sql | TransactionSql, q: string, j: string): Fragment => {
    const [question, job] = [sql(q), sql(j)];
    return sql`(${question}.state = 'pending' and ${job}.status = 'running' and ${job}.lease_token = ${question}.lease_token
        and ${job}.cancel_requested_at is null)`;
};

// `answerable` is the answer UPDATE's own condition, written once more as a read: the pending row
// whose attempt still holds the job's running lease with no stop requested. A pending row that
// fails it reads `closed` — computed here, never written.
//
// `work_asked_by` is who asked for the work the asking run belongs to: the first run of its request (198) names the
// thread of the task that asked, or none (a person, or the board). A first run that is not found is null, which
// fails the read in `toQuestion`: it is never "a person".
const questionSelect = (sql: Sql | TransactionSql, extra?: Fragment) => sql`
    select q.job_id, q.question_id, q.attempt, q.questions, q.state, q.answers, q.asked_at, q.answered_at,
           ${questionOpen(sql, 'q', 'j')} as answerable,
           au.id as answerer_id, au.github_login as answerer_login, au.display_name as answerer_name,
           au.avatar_url as answerer_avatar_url, q.answered_by_job_id, ar.root_job_id as answered_by_root_job_id,
           case when f.id is null then null
                when f.request_parent_root_job_id is not null then 'task' else 'person' end as work_asked_by
           ${extra ? sql`, ${extra}` : sql``}
    from job_question q
    join job j on j.org_id = q.org_id and j.id = q.job_id
    left join job f on f.org_id = j.org_id and f.id = coalesce(j.request_job_id, j.id)
    left join job ar on ar.org_id = q.org_id and ar.id = q.answered_by_job_id
    left join app_user au on au.id = q.answered_by
`;

function toQuestion(row: QuestionRow): JobQuestion {
    if (row.work_asked_by !== 'task' && row.work_asked_by !== 'person') {
        throw new Error('the request of the run that asked a question could not be read');
    }
    const answerer: UserRef | null = userRef(
        row.answerer_id,
        row.answerer_login,
        row.answerer_name,
        row.answerer_avatar_url
    );
    return {
        id: row.question_id,
        attempt: row.attempt,
        questions: row.questions,
        status: row.state === 'pending' && !row.answerable ? 'closed' : row.state,
        answerable: row.answerable,
        answers: row.answers,
        answeredBy: answerer,
        answeredByTask: row.answered_by_job_id === null ? null : { taskId: row.answered_by_root_job_id },
        workAskedBy: row.work_asked_by,
        askedAt: row.asked_at.toISOString(),
        answeredAt: row.answered_at ? row.answered_at.toISOString() : null,
    };
}

async function readQuestion(
    sql: Sql | TransactionSql,
    orgId: string,
    jobId: string,
    questionId: string
): Promise<JobQuestion | null> {
    const [row] = await sql<QuestionRow[]>`
        ${questionSelect(sql)}
        where q.org_id = ${orgId} and q.job_id = ${jobId} and q.question_id = ${questionId}
    `;
    return row ? toQuestion(row) : null;
}

/** The questions of each named job, oldest first — what `thread()` and `get()` attach to their rows. */
export async function questionsOfJobs(
    ctx: JobStoreContext,
    jobIds: readonly string[]
): Promise<Map<string, JobQuestion[]>> {
    const { sql, orgId } = ctx;
    const byJob = new Map<string, JobQuestion[]>();
    if (jobIds.length === 0) return byJob;
    const rows = await sql<QuestionRow[]>`
        ${questionSelect(sql)}
        where q.org_id = ${orgId} and q.job_id = any(${[...jobIds]}::uuid[])
        order by q.asked_at, q.question_id
    `;
    for (const row of rows) {
        const list = byJob.get(row.job_id) ?? [];
        list.push(toQuestion(row));
        byJob.set(row.job_id, list);
    }
    return byJob;
}

/** An open question of a task below another, with the task that asks (`root_job_id` of the asking run) and its title columns. */
export interface OpenQuestionBelow {
    taskId: string;
    title: string | null;
    titleOrigin: 'user' | 'agent' | null;
    command: string;
    jobId: string;
    question: JobQuestion;
}

/**
 * The open questions of every task below `rootId`, at any depth and listed or not, never its own, oldest first, at most
 * `limit`; `total` counts all of them. A question whose request cannot be read fails the read, as `toQuestion` does.
 */
export async function openQuestionsBelow(
    tx: Sql | TransactionSql,
    orgId: string,
    rootId: string,
    limit: number
): Promise<{ total: number; items: OpenQuestionBelow[] }> {
    const rows = await tx<
        (QuestionRow & {
            task_id: string;
            title: string | null;
            title_origin: 'user' | 'agent' | null;
            command: string;
            total: string;
        })[]
    >`
        ${questionSelect(
            tx,
            tx`j.root_job_id as task_id, count(*) over () as total,
               (select r.title from job r where r.org_id = j.org_id and r.id = j.root_job_id) as title,
               (select r.title_origin from job r where r.org_id = j.org_id and r.id = j.root_job_id) as title_origin,
               (select r.command from job r where r.org_id = j.org_id and r.id = j.root_job_id) as command`
        )}
        where q.org_id = ${orgId} and ${questionOpen(tx, 'q', 'j')}
          and j.root_job_id in (${subtreeRoots(tx, orgId, rootId)})
        order by q.asked_at, q.question_id
        limit ${limit}
    `;
    const total = rows[0] === undefined ? 0 : Number(rows[0].total);
    if (!Number.isSafeInteger(total)) throw new Error('the count of open questions is not a number');
    return {
        total,
        items: rows.map((row) => ({
            taskId: row.task_id,
            title: row.title,
            titleOrigin: row.title_origin,
            command: row.command,
            jobId: row.job_id,
            question: toQuestion(row),
        })),
    };
}

/**
 * Every answered question of this attempt — the heartbeat's delivery list. Keyed by the job's
 * attempt, not the lease: a takeover or a hand-back keeps the attempt and its agent session, so an
 * answer given under the replaced lease still reaches the claim that resumed the session.
 */
export async function answeredQuestionsOf(
    ctx: JobStoreContext,
    id: string
): Promise<{ questionId: string; answers: Answers }[]> {
    const { sql, orgId } = ctx;
    const rows = await sql<{ question_id: string; answers: Answers }[]>`
        select q.question_id, q.answers from job_question q
        join job j on j.org_id = q.org_id and j.id = q.job_id and j.attempts = q.attempt
        where q.org_id = ${orgId} and q.job_id = ${id} and q.state = 'answered'
        order by q.answered_at, q.question_id
    `;
    return rows.map((row) => ({ questionId: row.question_id, answers: row.answers }));
}

/**
 * A replay's question is stored answered: the deferred notification trigger emits only for a row still
 * pending at commit, and the heartbeat delivers the answer like a person's.
 */
async function insertQuestion(
    tx: TransactionSql,
    row: {
        orgId: string;
        id: string;
        leaseToken: string;
        job: { attempts: number; claim_seq: string; is_replay: boolean };
        ask: { questionId: string; questions: AskedQuestion[] };
    }
): Promise<void> {
    const { orgId, id, leaseToken, job, ask } = row;
    const auto = job.is_replay
        ? Object.fromEntries(ask.questions.map((entry) => [entry.question, REPLAY_QUESTION_ANSWER]))
        : null;
    await tx`
        insert into job_question (org_id, job_id, question_id, attempt, claim_seq, lease_token, questions,
                                  state, answers, answered_at)
        values (${orgId}, ${id}, ${ask.questionId}, ${job.attempts}, ${job.claim_seq}, ${leaseToken},
                ${tx.json(ask.questions as never)}, ${auto ? 'answered' : 'pending'},
                ${auto ? tx.json(auto as never) : null}, ${auto ? new Date() : null})
    `;
}

export async function askQuestionReport(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string,
    ask: { questionId: string; questions: AskedQuestion[] }
): Promise<AskQuestionResult> {
    const { sql, orgId } = ctx;
    return sql.begin(async (tx): Promise<AskQuestionResult> => {
        // The lease guard and the serializer in one: the row lock makes the count below and the
        // insert one step per job, so two concurrent asks cannot both see room for the last slot.
        const [job] = await tx<{ attempts: number; claim_seq: string; is_replay: boolean }[]>`
            select attempts, claim_seq, is_replay from job
            where org_id = ${orgId} and id = ${id} and status = 'running' and lease_token = ${leaseToken}
            for update
        `;
        if (!job) return { result: (await exists(tx, orgId, id)) ? 'lost' : 'missing' };
        const stored = await readQuestion(tx, orgId, id, ask.questionId);
        if (stored) {
            // The supervisor re-posts its pending questions to the claim that took the run over. A
            // pending row of this attempt still bound to the replaced lease moves to the caller's
            // pair, so it is answerable again and the new claim's heartbeat delivers the answer. The task above may
            // have found it closed in between, so it is told again (`parent_told_at`, 211).
            const rebound = await tx`
                update job_question set lease_token = ${leaseToken}, claim_seq = ${job.claim_seq},
                    parent_told_at = null
                where org_id = ${orgId} and job_id = ${id} and question_id = ${ask.questionId}
                  and state = 'pending' and attempt = ${job.attempts} and lease_token <> ${leaseToken}
            `;
            const question = rebound.count > 0 ? await readQuestion(tx, orgId, id, ask.questionId) : stored;
            return { result: 'existing', question: question! };
        }
        // Counted per claim, not per attempt: a takeover of an expired lease keeps the attempt.
        const [held] = await tx<{ held: number }[]>`
            select count(*)::int as held from job_question
            where org_id = ${orgId} and job_id = ${id} and claim_seq = ${job.claim_seq}
        `;
        if ((held?.held ?? 0) >= QUESTIONS_PER_ATTEMPT) return { result: 'limit' };
        await insertQuestion(tx, { orgId, id, leaseToken, job, ask });
        const question = await readQuestion(tx, orgId, id, ask.questionId);
        return { result: 'created', question: question! };
    });
}

/** The answer's key set must be the stored question texts, exactly. */
function answerKeysMismatch(questions: AskedQuestion[], answers: Answers): string | null {
    const keys = Object.keys(answers);
    const texts = questions.map((entry) => entry.question);
    if (keys.length === texts.length && texts.every((text) => Object.hasOwn(answers, text))) return null;
    return 'answers must have exactly one entry per question, keyed by its text';
}

export async function answerQuestionBy(
    ctx: JobStoreContext,
    answer: { id: string; questionId: string; answers: Answers; answeredBy: Answerer }
): Promise<AnswerQuestionResult> {
    const { sql, orgId } = ctx;
    const { id, questionId, answers, answeredBy } = answer;
    const claim = typeof answeredBy === 'object' && answeredBy !== null ? answeredBy : undefined;
    const person = claim === undefined ? (answeredBy as string | null) : null;
    return onTarget(sql, { orgId, id, claim }, async (tx): Promise<AnswerQuestionResult> => {
        const [stored] = await tx<{ questions: AskedQuestion[] }[]>`
            select questions from job_question
            where org_id = ${orgId} and job_id = ${id} and question_id = ${questionId}
        `;
        if (!stored) return { result: 'unknown' };
        const mismatch = answerKeysMismatch(stored.questions, answers);
        if (mismatch !== null) return { result: 'invalid', message: mismatch };
        // ONE conditional update: pending, the job running under THIS question's lease, no stop
        // requested. A second or concurrent answer finds the state already `answered` and matches
        // nothing, so an answer lands once.
        const landed = await tx<{ question_id: string }[]>`
            update job_question q set state = 'answered', answers = ${tx.json(answers as never)},
                answered_by = ${person}, answered_by_job_id = ${claim?.jobId ?? null}, answered_at = now()
            from job j
            where q.org_id = ${orgId} and q.job_id = ${id} and q.question_id = ${questionId}
              and j.org_id = q.org_id and j.id = q.job_id
              and ${questionOpen(tx, 'q', 'j')}
            returning q.question_id
        `;
        const question = await readQuestion(tx, orgId, id, questionId);
        if (!question) return { result: 'unknown' };
        if (landed[0]) return { result: 'ok', question };
        if (question.status === 'answered') return { result: 'refused', reason: 'answered', question };
        return { result: 'refused', reason: question.status === 'expired' ? 'expired' : 'closed' };
    });
}

/** One question the agent asked, as validated at the door (`POST /api/jobs/:id/question`). */
export interface AskedQuestion {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description?: string }[];
}

/**
 * One AskUserQuestion call of one attempt (050). `closed` is never stored: it is a `pending` row
 * whose attempt no longer holds the job's running lease, or whose job has a stop requested.
 * `answerable` is exactly the condition the answer UPDATE enforces.
 */
export interface JobQuestion {
    /** The agent's `tool_use_id`. */
    id: string;
    attempt: number;
    questions: AskedQuestion[];
    status: 'pending' | 'answered' | 'expired' | 'closed';
    answerable: boolean;
    /** Question text → the answer; null until answered. Member content — never logged. */
    answers: Record<string, string> | null;
    answeredBy: UserRef | null;
    /**
     * The task whose run answered, when no person did (`answered_by_job_id`, 211): `taskId` is that run's thread root, the
     * id every tool calls a task. The column has no foreign key, so the answering run's row may be gone (retention):
     * `taskId` is then null. It is still a task's answer, never a person's, and the read does not fail.
     */
    answeredByTask: { taskId: string | null } | null;
    /** Who asked for the work of the asking run: another `task`, or a `person` (or the board). */
    workAskedBy: 'task' | 'person';
    askedAt: string;
    answeredAt: string | null;
}

/** What a worker's question report did: a new row (`created`) or the stored one (`existing`). */
export type AskQuestionResult =
    | { result: 'created' | 'existing'; question: JobQuestion }
    | { result: 'lost' | 'missing' | 'limit' };

/**
 * What a member's answer did. `invalid` is a key set that does not match the stored question
 * texts; `refused` carries the stored question for `answered` (its answer and answerer ride the
 * 409), and nothing for `expired` or `closed`.
 */
export type AnswerQuestionResult =
    | { result: 'ok'; question: JobQuestion }
    | { result: 'refused'; reason: 'answered'; question: JobQuestion }
    | { result: 'refused'; reason: 'expired' | 'closed' }
    | { result: 'invalid'; message: string }
    | { result: 'unknown' };

/** The question slice of the store: the agent's ask and the member's answer. */
export function questionMethods(ctx: JobStoreContext): JobQuestionStore {
    return {
        async askQuestion(id, leaseToken, ask) {
            return askQuestionReport(ctx, id, leaseToken, ask);
        },

        async answerQuestion(id, questionId, answers, answeredBy) {
            return answerQuestionBy(ctx, { id, questionId, answers, answeredBy });
        },
    };
}
