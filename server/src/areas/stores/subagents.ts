import { createOrgSubagentStore } from '../../db/org-subagent-store.js';
import type { OrgStoreContext } from './context.js';

/** The subagents the organization offers every running task (215). */
export const subagentStores = ({ sql, orgId }: OrgStoreContext) => ({
    orgSubagents: createOrgSubagentStore({ sql, orgId }),
});
