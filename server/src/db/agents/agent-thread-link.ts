import type { TransactionSql } from 'postgres';

/**
 * The pull request a task published joins the thread's links (186; docs/agent-follow-ups.md). Runs in the verdict
 * transaction after `recordPublication`, under the PR advisory lock. Nothing for a thread without an agent, a thread
 * that is done or archived, a pull request the thread already linked (open or closed: a closed link never reopens), or a
 * pull request another open link of the same agent already holds.
 */
export async function linkPublishedPrInTx(
    tx: TransactionSql,
    orgId: string,
    publication: { rootJobId: string; repo: string; prNumber: number }
): Promise<boolean> {
    const rows = await tx<{ id: string }[]>`
        insert into agent_thread_link (org_id, agent_id, kind, repo, number, root_job_id, invocation_id)
        select r.org_id, r.agent_id, 'github_pr', ${publication.repo.toLowerCase()}, ${publication.prNumber}, r.id,
               (select i.id from agent_invocation i
                where i.org_id = r.org_id and i.root_job_id = r.id
                order by i.created_at, i.id limit 1)
        from job r
        where r.org_id = ${orgId} and r.id = ${publication.rootJobId} and r.agent_id is not null
          and not exists (
              select 1 from agent_thread_link k
              where k.org_id = r.org_id and k.root_job_id = r.id and k.kind = 'github_pr'
                and k.repo = ${publication.repo.toLowerCase()} and k.number = ${publication.prNumber}
          )
          and not exists (
              select 1 from job m
              where m.org_id = r.org_id and m.root_job_id = r.id
                and (m.done_at is not null or m.archived_at is not null)
          )
        on conflict (org_id, agent_id, kind, repo, number) where closed_at is null do nothing
        returning id
    `;
    return rows.length > 0;
}
