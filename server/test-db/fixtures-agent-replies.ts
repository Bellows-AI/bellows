import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';

/** An agent row with the minimum columns (migration 180); returns its id. */
export async function insertAgent(sql: Sql, org: string, name = 'Fixer'): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
        insert into agent (org_id, slug, name, prompt_template, repos, repo, executor)
        values (${org}, ${`a-${randomUUID().slice(0, 8)}`}, ${name}, 'do {{task}}', ${['acme/api']}, 'acme/api', 'claude')
        returning id
    `;
    return row!.id;
}

/** An invocation row written directly (invokeAgent does not exist yet); returns its id. */
export async function insertInvocation(
    sql: Sql,
    org: string,
    agentId: string,
    { rootJobId, replyTarget = { github_pr: 'acme/api#7' } }: { rootJobId: string | null; replyTarget?: unknown }
): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
        insert into agent_invocation (org_id, agent_id, source, dedupe_key, request_fingerprint, reply_target, root_job_id)
        values (${org}, ${agentId}, 'api', ${randomUUID()}, 'fp',
                ${replyTarget === null ? null : sql.json(replyTarget as Parameters<Sql['json']>[0])}, ${rootJobId})
        returning id
    `;
    return row!.id;
}
