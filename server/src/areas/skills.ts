import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { skillRoutes } from '../routes/skills.js';
import { skillStoreRoutes } from '../routes/skills-store.js';
import { skillCatalog } from '../skills.js';

/** The built-in skill catalog and the org's stored skills. */
export async function registerSkillsArea(
    app: FastifyInstance,
    { orgs, version }: Pick<AppDeps, 'orgs'> & { version: string }
): Promise<void> {
    await app.register(skillRoutes(skillCatalog, orgs, { version }));
    await app.register(skillStoreRoutes({ orgs, builtin: skillCatalog }));
}
