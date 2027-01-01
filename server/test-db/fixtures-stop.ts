import type { Sql } from 'postgres';

/** Makes the thread rooted at `child` a task started by the thread rooted at `top`. */
export const linkBelow = (sql: Sql, org: string, child: string, top: string) =>
    sql`update job set orchestrator_root_job_id = ${top} where org_id = ${org} and id = ${child}`;

/** The fence of a committed stop of `top`, as `stopJob` writes it, without the cascade. */
export const stopFence = (sql: Sql, org: string, top: string) =>
    sql`
        insert into task_stop (org_id, root_job_id, stopped_at) values (${org}, ${top}, clock_timestamp())
        on conflict (org_id, root_job_id) do update set stopped_at = clock_timestamp(), revision = task_stop.revision + 1,
            cascaded_at = null
    `;

/**
 * A stop of `top` that has taken its root and written its fence but not committed: what a run the board derives from an
 * older run meets when it starts in that window. `commit` lets it land.
 */
export async function uncommittedStop(sql: Sql, org: string, top: string): Promise<{ commit(): Promise<void> }> {
    let release!: () => void;
    const go = new Promise<void>((resolve) => {
        release = resolve;
    });
    let begun!: () => void;
    const started = new Promise<void>((resolve) => {
        begun = resolve;
    });
    const done = sql.begin(async (tx) => {
        await tx`select id from job where org_id = ${org} and id = ${top} for no key update`;
        await tx`
            insert into task_stop (org_id, root_job_id, stopped_at) values (${org}, ${top}, clock_timestamp())
            on conflict (org_id, root_job_id) do update set stopped_at = clock_timestamp(), cascaded_at = null
        `;
        begun();
        await go;
    });
    await Promise.race([started, done]);
    return {
        commit: async () => {
            release();
            await done;
        },
    };
}

/**
 * The act of a person on `top`, as `archiveJobThread` writes it, without the stop fence and the cascade: the stamp on
 * the thread (an archive act counts only while the root it names carries it) and the row of `task_archive`.
 */
export async function archiveAct(sql: Sql, org: string, top: string, archived = true): Promise<void> {
    await sql`
        update job set archived_at = ${archived ? sql`now()` : null}
        where org_id = ${org} and root_job_id = ${top}
    `;
    await sql`
        insert into task_archive (org_id, root_job_id, archived, acted_at) values (${org}, ${top}, ${archived}, clock_timestamp())
        on conflict (org_id, root_job_id) do update set archived = excluded.archived, acted_at = clock_timestamp(),
            revision = task_archive.revision + 1, cascaded_at = null
    `;
}

/** An archive of `top` that holds its root and has written the stamp and the act but not committed. */
export async function uncommittedArchive(sql: Sql, org: string, top: string): Promise<{ commit(): Promise<void> }> {
    let release!: () => void;
    const go = new Promise<void>((resolve) => {
        release = resolve;
    });
    let begun!: () => void;
    const started = new Promise<void>((resolve) => {
        begun = resolve;
    });
    const done = sql.begin(async (tx) => {
        await tx`select id from job where org_id = ${org} and id = ${top} for no key update`;
        await archiveAct(tx as unknown as Sql, org, top);
        begun();
        await go;
    });
    await Promise.race([started, done]);
    return {
        commit: async () => {
            release();
            await done;
        },
    };
}
