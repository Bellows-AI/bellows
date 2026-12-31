import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { skillRoutes } from '../routes/skills.js';
import { skillStoreRoutes } from '../routes/skills-store.js';
import { orgSubagentRoutes } from '../routes/org-subagents.js';
import { subagentRoutes } from '../routes/subagents.js';
import { skillCatalog } from '../skills.js';

/** The built-in skill catalog, the org's stored skills and the subagents of a repository. */
export async function registerSkillsArea(
    app: FastifyInstance,
    { orgs, version }: Pick<AppDeps, 'orgs'> & { version: string }
): Promise<void> {
    await app.register(skillRoutes(skillCatalog, orgs, { version }));
    await app.register(skillStoreRoutes({ orgs, builtin: skillCatalog }));
    await app.register(subagentRoutes(orgs));
    await app.register(orgSubagentRoutes(orgs));
}
