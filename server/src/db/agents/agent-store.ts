import type { Fragment, Sql } from 'postgres';
import type { AgentAccess, AgentParam, AgentView, AgentWrite } from '@factory-ai/core/contract';
import { AGENT_SLUG, ERROR_CODES, READ_ONLY_WORKFLOW_MESSAGE } from '@factory-ai/core/contract';
import { satisfyWaitingForDelegation } from '../connection-bindings.js';
import { UUID } from '../../identifiers.js';
import { type DelegateResult, delegationMethods, insertBot, removeBot, renameBot } from './agent-bot.js';
import type { WorkflowDefinition } from '../workflows/workflow-schema.js';
import type { WorkflowRecord } from '../workflows/workflow-store.js';

/** The version of the frozen copy a task carries; the invoke path writes it, a reader checks it. */
export const AGENT_SNAPSHOT_VERSION = 1;

/** What `job.agent_snapshot` freezes at invoke time: the saved agent and its workflow, so later edits never change a running thread. */
export interface AgentSnapshot {
    version: typeof AGENT_SNAPSHOT_VERSION;
    agentId: string;
    slug: string;
    name: string;
    promptTemplate: string;
    params: AgentParam[];
    workflow: { id: string; name: string; definition: WorkflowDefinition; paramMap: Record<string, string> } | null;
    repos: string[];
    repo: string;
    baseBranch: string | null;
    executor: string;
    executorScope: 'org';
    skills: string[];
    model: string | null;
    botUserId: string | null;
}

/** The frozen copy of `agent` and its resolved workflow; a workflow that does not match the agent's reference is a caller bug. */
export function snapshotOf(
    agent: AgentView,
    workflow: Pick<WorkflowRecord, 'id' | 'name' | 'definition'> | null
): AgentSnapshot {
    if ((agent.workflow === null) !== (workflow === null) || (workflow !== null && agent.paramMap === null)) {
        throw new Error('agent snapshot: workflow does not match the agent');
    }
    return {
        version: AGENT_SNAPSHOT_VERSION,
        agentId: agent.id,
        slug: agent.slug,
        name: agent.name,
        promptTemplate: agent.promptTemplate,
        params: agent.params,
        workflow:
            workflow === null
                ? null
                : {
                      id: workflow.id,
                      name: workflow.name,
                      definition: workflow.definition,
                      paramMap: agent.paramMap as Record<string, string>,
                  },
        repos: agent.repos,
        repo: agent.repo,
        baseBranch: agent.baseBranch,
        executor: agent.executor,
        executorScope: 'org',
        skills: agent.skills,
        model: agent.model,
        botUserId: agent.botUserId,
    };
}

export type AgentRefusal = { refused: true; code: string; message: string };

interface AgentRow {
    id: string;
    slug: string;
    name: string;
    description: string;
    prompt_template: string;
    params: AgentParam[];
    workflow_id: string | null;
    workflow_name: string | null;
    param_map: Record<string, string> | null;
    repos: string[];
    repo: string;
    base_branch: string | null;
    executor: string;
    skills: string[];
    model: string | null;
    bot_user_id: string | null;
    enabled: boolean;
    access: AgentAccess;
    created_by: string | null;
    created_at: Date;
    updated_at: Date;
}

const toView = (row: AgentRow): AgentView => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    promptTemplate: row.prompt_template,
    params: row.params,
    workflow: row.workflow_id === null ? null : { id: row.workflow_id, name: row.workflow_name },
    paramMap: row.param_map,
    repos: row.repos,
    repo: row.repo,
    baseBranch: row.base_branch,
    executor: row.executor,
    skills: row.skills,
    model: row.model,
    botUserId: row.bot_user_id,
    enabled: row.enabled,
    access: row.access,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
});

const PG_UNIQUE_VIOLATION = '23505';
const PG_FOREIGN_KEY_VIOLATION = '23503';
const PG_CHECK_VIOLATION = '23514';
const ACCESS_CHECK = 'agent_access_ck';
const SLUG_UNIQUE = 'agent_slug_uk';
const slugTaken = (slug: string): AgentRefusal => ({
    refused: true,
    code: ERROR_CODES.AGENT_SLUG_TAKEN,
    message: `an agent with the slug "${slug}" already exists`,
});
const isSlugViolation = (e: unknown): boolean =>
    typeof e === 'object' &&
    e !== null &&
    (e as { code?: string }).code === PG_UNIQUE_VIOLATION &&
    (e as { constraint_name?: string }).constraint_name === SLUG_UNIQUE;
/** The refusal a violated constraint of a write means, or the error itself. */
function refusalOf(e: unknown, w: AgentWrite): AgentRefusal {
    if (isSlugViolation(e)) return slugTaken(w.slug);
    const { code, constraint_name: constraint } = (e ?? {}) as { code?: string; constraint_name?: string };
    if (code !== PG_CHECK_VIOLATION || constraint !== ACCESS_CHECK) throw e;
    return { refused: true, code: ERROR_CODES.BAD_WORKFLOW, message: READ_ONLY_WORKFLOW_MESSAGE };
}
const isInUse = (e: unknown): boolean =>
    typeof e === 'object' && e !== null && (e as { code?: string }).code === PG_FOREIGN_KEY_VIOLATION;

/** The org's saved agents (180). Every statement names `org_id`; the request role's policy backs it. */
export function createAgentStore({ sql, orgId, ready }: { sql: Sql; orgId: string; ready?: Promise<unknown> }) {
    const gate = async () => {
        if (ready) await ready;
    };
    const delegation = delegationMethods({ sql, orgId, gate });
    const select = (where: Fragment) => sql<AgentRow[]>`
        select a.*, w.name as workflow_name
        from agent a
        left join workflow w on w.org_id = a.org_id and w.id = a.workflow_id
        where a.org_id = ${orgId} and ${where}
        order by a.slug asc
    `;
    const paramMapOf = (w: AgentWrite) => (w.paramMap === null ? null : sql.json(w.paramMap as never));

    return {
        async create(w: AgentWrite, createdBy: string | null): Promise<{ id: string } | AgentRefusal> {
            await gate();
            try {
                return await sql.begin(async (tx) => {
                    const botUserId = await insertBot(tx, orgId, w.name);
                    const [row] = await tx<{ id: string }[]>`
                        insert into agent (
                            org_id, slug, name, description, prompt_template, params, workflow_id, param_map,
                            repos, repo, base_branch, executor, skills, model, bot_user_id, enabled, access, created_by
                        ) values (
                            ${orgId}, ${w.slug}, ${w.name}, ${w.description}, ${w.promptTemplate},
                            ${tx.json(w.params as never)}, ${w.workflowId}, ${paramMapOf(w)},
                            ${tx.array(w.repos)}, ${w.repo}, ${w.baseBranch}, ${w.executor},
                            ${tx.array(w.skills)}, ${w.model}, ${botUserId}, ${w.enabled ?? true}, ${w.access ?? 'write'},
                            ${createdBy}
                        ) returning id
                    `;
                    return { id: row!.id };
                });
            } catch (e) {
                return refusalOf(e, w);
            }
        },

        /** A full replacement; `enabled` undefined keeps the stored value. */
        async update(id: string, w: AgentWrite): Promise<{ id: string } | { notFound: true } | AgentRefusal> {
            await gate();
            try {
                return await sql.begin(async (tx) => {
                    const rows = await tx<{ id: string; bot_user_id: string | null }[]>`
                        update agent set
                            slug = ${w.slug}, name = ${w.name}, description = ${w.description},
                            prompt_template = ${w.promptTemplate}, params = ${tx.json(w.params as never)},
                            workflow_id = ${w.workflowId}, param_map = ${paramMapOf(w)},
                            repos = ${tx.array(w.repos)}, repo = ${w.repo}, base_branch = ${w.baseBranch},
                            executor = ${w.executor}, skills = ${tx.array(w.skills)}, model = ${w.model},
                            enabled = coalesce(${w.enabled ?? null}::boolean, enabled),
                            access = coalesce(${w.access ?? null}::text, access), updated_at = now()
                        where org_id = ${orgId} and id = ${id}
                        returning id, bot_user_id
                    `;
                    if (rows[0]?.bot_user_id) await renameBot(tx, rows[0].bot_user_id, w.name);
                    return rows[0] ? { id: rows[0].id } : { notFound: true as const };
                });
            } catch (e) {
                return refusalOf(e, w);
            }
        },

        async get(id: string): Promise<AgentView | null> {
            await gate();
            const rows = await select(sql`a.id = ${id}`);
            return rows[0] ? toView(rows[0]) : null;
        },

        async getBySlug(slug: string): Promise<AgentView | null> {
            await gate();
            const rows = await select(sql`a.slug = ${slug}`);
            return rows[0] ? toView(rows[0]) : null;
        },

        /** A uuid resolves by id, a slug by slug; anything else is null. */
        async getByRef(ref: string): Promise<AgentView | null> {
            if (UUID.test(ref)) return this.get(ref);
            return AGENT_SLUG.test(ref) ? this.getBySlug(ref) : null;
        },

        async list(): Promise<AgentView[]> {
            await gate();
            return (await select(sql`true`)).map(toView);
        },

        async setEnabled(id: string, enabled: boolean): Promise<boolean> {
            await gate();
            const rows = await sql<{ id: string }[]>`
                update agent set enabled = ${enabled}, updated_at = now()
                where org_id = ${orgId} and id = ${id} returning id
            `;
            return rows.length > 0;
        },

        /** `in_use` while a task or an invocation references the agent: disable it instead. */
        async remove(id: string): Promise<'removed' | 'not_found' | 'in_use'> {
            await gate();
            return sql.begin(async (tx) => {
                // Only the agent's own delete answers `in_use`: a foreign key failing on the bot is a different fault.
                let rows: { id: string; bot_user_id: string | null }[];
                try {
                    rows = await tx.savepoint(
                        (sp) => sp<{ id: string; bot_user_id: string | null }[]>`
                            delete from agent where org_id = ${orgId} and id = ${id} returning id, bot_user_id
                        `
                    );
                } catch (e) {
                    if (isInUse(e)) return 'in_use' as const;
                    throw e;
                }
                if (!rows[0]) return 'not_found' as const;
                if (rows[0].bot_user_id) await removeBot(tx, rows[0].bot_user_id);
                return 'removed' as const;
            });
        },

        ...delegation,

        /**
         * Delegates, then binds the connection to every thread run as the agent's bot that waits on its provider.
         * The second step is one short transaction per thread (see `satisfyWaitingForDelegation`) and runs on
         * a repeated delegation too, so a failure there is healed by repeating the call.
         */
        async delegateConnection(agentId: string, connectionId: string, actorId: string): Promise<DelegateResult> {
            const result = await delegation.delegateConnection(agentId, connectionId, actorId);
            if (result !== 'delegated' && result !== 'already') return result;
            const [agent] = await sql<{ bot_user_id: string | null }[]>`
                select bot_user_id from agent where org_id = ${orgId} and id = ${agentId}
            `;
            const botUserId = agent?.bot_user_id ?? null;
            if (botUserId !== null) {
                await satisfyWaitingForDelegation(sql, { orgId, botUserId, connectionId, delegatedBy: actorId });
            }
            return result;
        },
    };
}

export type AgentStore = ReturnType<typeof createAgentStore>;
