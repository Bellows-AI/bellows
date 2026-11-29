import { createWorkflowStore } from '../../db/workflows/workflow-store.js';
import type { OrgStoreContext } from './context.js';

/** The workflow definitions a task may walk, stored per scope inside the org. */
export const workflowStores = ({ sql, orgId, ready }: OrgStoreContext) => ({
    workflows: createWorkflowStore({ sql, orgId, ready }),
});
