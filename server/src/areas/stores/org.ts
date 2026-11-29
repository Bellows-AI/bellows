import { createOrgExport } from '../../db/org-export.js';
import type { OrgObjectContext } from './context.js';

/** The org's export over the process's object store, or undefined when none was configured. */
export const orgExportStores = ({ sql, orgId, backend }: OrgObjectContext) =>
    backend ? createOrgExport({ sql, objects: backend.objects, prefix: backend.prefix, orgId }) : undefined;
