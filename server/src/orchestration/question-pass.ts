import type { Sql, TransactionSql } from 'postgres';
import { lockThreadRootInTx } from '../db/connection-bindings.js';
import { isBusy } from '../db/jobs/caller-claim.js';
import { dropWakesOfRunsBefore } from '../db/task-wait-store.js';
import { questionOpen } from '../db/jobs/job-store-questions.js';
import { coveredRun } from '../db/jobs/task-stop-fence.js';
import type { OrgDelegation } from '../db/org-delegation.js';
import { logger } from '../log.js';
import { continueParent } from './continue-parent.js';

/**
 * The pass that tells an idle task that a task it started waits for an answer (211, docs/orchestration.md). It is no
 * wake row and no trigger: `job_question.parent_told_at` says whether the task that asked for the work was told, and the
 * pass looks for open questions that have none. Whether a question is still open is judged again under the lock, when
 * the parent is started, so one that was answered or closed meanwhile starts nobody.
 *
 * Only for work the parent asked for itself (the first run of the asking run's request names the parent's thread), never
 * for a subtask (it ends with the run that asked for it, so its parent runs while it can ask), and never while the
 * organization has delegation off (the parent could not answer). Safe on every replica: one transaction per parent
 * takes the parent's root and then the questions `skip locked`, and the answer of a task takes the same two in the same
 * order. Question text is never read here, never written into the follow-up and never logged.
 */
export interface QuestionPassStore {
    /** One pass: tells at most `max` parents. A parent that fails is logged, holds back no other, and is thrown at the end. */
    tell(max: number): Promise<QuestionTally>;
}

export interface QuestionTally {
    /** Parents started with a follow-up. */
    told: number;
    /** Parents whose questions nobody can be told of (closed, covered by a stop): marked, so they are not asked again. */
    skipped: number;
    /** Left for the next pass: the parent runs, or a root above was busy. */
    waiting: number;
}

/** Parents tried per pass; the rest waits for the next one. */
export const QUESTION_PARENTS_PER_PASS = 25;
/** The questions one follow-up names; the rest keeps its place (it is not marked) for the next one. */
export const QUESTIONS_PER_FOLLOW_UP = 50;
/** Rows one read of a parent's questions returns, after the filter: a bound, never a place in line. */
const CANDIDATE_READ_LIMIT = 500;

interface Candidate {
    job_id: string;
    question_id: string;
    root_job_id: string;
    asker: string | null;
}

/**
 * The questions the pass may tell: open, not told, in a thread that is no subtask's, of work the thread above asked for
 * itself, and of a run no stop above covers (a stop of the parent included). Selects the `from` and `where` only, so the
 * list of parents, the read of one parent's questions and the mark all use one filter.
 */
const eligible = (q: Sql | TransactionSql, orgId: string) => q`
    from job_question jq
    join job j on j.org_id = jq.org_id and j.id = jq.job_id
    join job r on r.org_id = j.org_id and r.id = j.root_job_id
    join job f on f.org_id = j.org_id and f.id = coalesce(j.request_job_id, j.id)
    where jq.org_id = ${orgId}
      and jq.parent_told_at is null
      and ${questionOpen(q, 'jq', 'j')}
      and r.orchestrator_root_job_id is not null
      and r.source_root_job_id is null
      and f.request_parent_root_job_id = r.orchestrator_root_job_id
      and not ${coveredRun(q, 'j')}
`;

/**
 * The follow-up's text: which tasks ask, by id, and how to read and answer. No word of any question or answer is in
 * it: the parent reads them with `list_questions`, as data written by another agent.
 */
export function renderQuestionCommand(
    questions: readonly { rootJobId: string; questionId: string }[],
    waitIds: readonly string[]
): string {
    const lines = [
        'Factory: tasks you started ask a question each and wait for an answer. Read them with list_questions, and answer what you know with answer_question; leave the rest to a person.',
        ...questions.map((entry) => `- task ${entry.rootJobId}: question ${entry.questionId}`),
        'A question that is answered by now needs nothing: that is fine.',
        ...waitIds.map(
            (id) =>
                `You also have a pending wait (${id}): answer, then end your turn; the wait goes on until its deadline.`
        ),
    ];
    return lines.join('\n');
}

type Outcome = 'told' | 'skipped' | 'waiting' | 'gone';

async function tellOne(
    tx: TransactionSql,
    { orgId, parentRootId, githubApp }: { orgId: string; parentRootId: string; githubApp: boolean }
): Promise<Outcome> {
    // The root first, as every pass takes it: the answer of a task and this pass never wait for each other in a circle.
    if (!(await lockThreadRootInTx(tx, orgId, parentRootId))) return 'gone';
    // The same filter again, under the lock: a question answered, closed or told meanwhile is not here any more.
    const rows = await tx<Candidate[]>`
        select jq.job_id, jq.question_id, j.root_job_id, j.asked_by_job_id as asker
        ${eligible(tx, orgId)} and r.orchestrator_root_job_id = ${parentRootId}
        order by jq.asked_at, jq.job_id, jq.question_id
        limit ${CANDIDATE_READ_LIMIT}
        for update of jq skip locked
    `;
    const first = rows[0];
    if (!first) return 'gone';
    // One request at a time: the follow-up continues the run that asked for the work, so the answer belongs to the
    // right request when several wait. Questions of another request take their turn once the parent is idle again.
    const named = rows.filter((row) => row.asker === first.asker).slice(0, QUESTIONS_PER_FOLLOW_UP);
    const waits = await tx<{ id: string }[]>`
        select id from task_wait
        where org_id = ${orgId} and parent_root_job_id = ${parentRootId} and state = 'pending'
        order by created_at, id
    `;
    const continued = await continueParent(tx, {
        orgId,
        parentRootId,
        command: renderQuestionCommand(
            named.map((row) => ({ rootJobId: row.root_job_id, questionId: row.question_id })),
            waits.map((wait) => wait.id)
        ),
        githubApp,
        continuesRunId: first.asker ?? undefined,
    });
    if (continued.kind === 'busy') return 'waiting';
    // The continued request may wait itself: its earlier runs told the task above of something that goes on, and the new
    // run replaces them, as after a wake (`deliverParent`) or a person's follow-up. Same transaction as the follow-up.
    if (continued.kind === 'created') await dropWakesOfRunsBefore(tx, orgId, continued.id);
    // Created, or nobody will be told (closed, covered): either way these questions are not asked again, and a person
    // can still answer them.
    await tx`
        update job_question set parent_told_at = clock_timestamp()
        where org_id = ${orgId} and parent_told_at is null
          and (job_id, question_id) in (
              select * from unnest(${named.map((row) => row.job_id)}::uuid[], ${named.map((row) => row.question_id)}::text[])
          )
    `;
    return continued.kind === 'created' ? 'told' : 'skipped';
}

export function createQuestionPassStore({
    sql,
    orgId,
    ready,
    githubApp,
    delegation,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    githubApp: boolean;
    delegation: Pick<OrgDelegation, 'enabled'>;
}): QuestionPassStore {
    const log = logger('orchestration');

    /** One parent: its questions marked tried first, in a statement of its own, then told in a transaction of its own. */
    async function tryOne(parentRootId: string, tally: QuestionTally): Promise<void> {
        // Whatever comes of the transaction: a parent that always fails would keep the first place of every pass.
        // `skip locked`: this statement never waits for a row another pass holds, so it cannot be one side of a circle with
        // the transaction that tells the same questions.
        await sql`
            update job_question u set parent_tried_at = clock_timestamp()
            where u.org_id = ${orgId} and (u.job_id, u.question_id) in (
                select jq.job_id, jq.question_id ${eligible(sql, orgId)} and r.orchestrator_root_job_id = ${parentRootId}
                for update of jq skip locked
            )
        `;
        const outcome = await sql.begin((tx) => tellOne(tx, { orgId, parentRootId, githubApp }));
        if (outcome === 'told') tally.told += 1;
        else if (outcome === 'skipped') tally.skipped += 1;
        else if (outcome === 'waiting') tally.waiting += 1;
    }

    return {
        async tell(max) {
            await ready;
            const tally: QuestionTally = { told: 0, skipped: 0, waiting: 0 };
            // Off: nothing is told and nothing is marked, so an open question is told once it is on again. A read that
            // failed or is not a boolean is no answer: it throws and the next pass asks again.
            const on: unknown = await delegation.enabled();
            if (typeof on !== 'boolean') throw new Error('the delegation setting is not a boolean: nobody is told');
            if (!on) return tally;
            // The least recently tried first, filtered before the limit: a parent with nothing to tell holds no place.
            const parents = await sql<{ parent: string }[]>`
                select r.orchestrator_root_job_id as parent
                ${eligible(sql, orgId)}
                group by r.orchestrator_root_job_id
                order by min(coalesce(jq.parent_tried_at, '-infinity'::timestamptz)), r.orchestrator_root_job_id
                limit ${max}
            `;
            let failure: { error: unknown } | undefined;
            for (const { parent } of parents) {
                try {
                    await tryOne(parent, tally);
                } catch (e) {
                    // A root above is busy (a stop or an answer in flight): nothing was written, the next pass asks again.
                    if (isBusy(e)) {
                        tally.waiting += 1;
                        continue;
                    }
                    log.error({ orgId, parentRootId: parent, err: e }, 'a question could not be told to its parent');
                    failure ??= { error: e };
                }
            }
            if (failure) throw failure.error;
            return tally;
        },
    };
}
