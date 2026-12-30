import { createOrgDelegation } from '../../db/org-delegation.js';
import { createOrgExport } from '../../db/org-export.js';
import type { OrgObjectContext, OrgStoreContext } from './context.js';

/** The org's export over the process's object store, or undefined when none was configured. */
export const orgExportStores = ({ sql, orgId, backend }: OrgObjectContext) =>
    backend ? createOrgExport({ sql, objects: backend.objects, prefix: backend.prefix, orgId }) : undefined;

/** The org's task-delegation setting (`GET`/`PUT /api/org/delegation`). */
export const orgDelegationStores = ({ sql, orgId }: Pick<OrgStoreContext, 'sql' | 'orgId'>) =>
    createOrgDelegation({ sql, orgId });
