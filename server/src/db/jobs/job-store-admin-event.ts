import type { TransactionSql } from 'postgres';
import type { AdminAction } from '@factory-ai/core/contract';
import { recordAudit, userActor } from '../audit-log.js';

/**
 * Emits `task.admin_action` in the action's own transaction, after the write it records succeeded, so the
 * action never commits without its event. Nothing is written when the actor is the thread's owner (the root's
 * `execution_user_id`), so an owner's own action and a replay that reaches no insert emit nothing. The same transaction writes
 * the organization's audit row (`task.admin_action`) for exactly the events it emits.
 * A thread that runs as an agent's bot (its root has an agent_id) emits nothing: the owner is a bot.
 */
export async function insertAdminActionEvent(
    tx: TransactionSql,
    input: { orgId: string; jobId: string; action: AdminAction; actorId: string | null }
): Promise<void> {
    const { orgId, jobId, action, actorId } = input;
    if (!actorId) return;
    const rows = await tx<{ org_id: string; id: string; author_user_id: string | null }[]>`
        insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, command, reason, pr_url,
                                        action, actor_user_id, actor_login, author_user_id, author_login, occurred_at)
        select j.org_id,
               md5(${jobId}::text || '/task.admin_action')::uuid,
               'task.admin_action',
               j.id,
               j.root_job_id,
               j.repo,
               j.command,
               null,
               null,
               ${action},
               ${actorId}::uuid,
               (select a.github_login from app_user a where a.id = ${actorId}::uuid),
               r.execution_user_id,
               (select o.github_login from app_user o where o.id = r.execution_user_id),
               now()
        from job j
        join job r on r.org_id = j.org_id and r.id = j.root_job_id
        where j.org_id = ${orgId} and j.id = ${jobId} and not j.is_replay
          and r.execution_user_id is distinct from ${actorId}::uuid
          and r.agent_id is null
        on conflict (org_id, id) do nothing
        returning org_id, id, author_user_id
    `;
    if (!rows[0]) return;
    await tx`select notification_event_fan_out(${rows[0].org_id}, ${rows[0].id})`;
    await recordAudit(tx, {
        orgId,
        actor: userActor(actorId),
        action: 'task.admin_action',
        target: jobId,
        detail: { action, owner: rows[0].author_user_id },
    });
}
