import { createSkillStore } from '../../db/skill-store.js';
import type { OrgObjectContext } from './context.js';

/** The org's skill store over the process's object store, or undefined when none was configured. */
export const skillStores = ({ sql, orgId, backend }: OrgObjectContext) =>
    backend ? createSkillStore({ sql, objects: backend.objects, orgId, prefix: backend.prefix }) : undefined;
