import { createAttachmentRows } from '../../attachments/attachment-rows.js';
import { createAttachmentStore } from '../../attachments/attachment-store.js';
import type { OrgObjectContext } from './context.js';

/** The org's attachment index over the process's object store, or undefined when none was configured. */
export const attachmentStores = ({ sql, orgId, ready, config, backend }: OrgObjectContext) =>
    backend
        ? createAttachmentStore({
              rows: createAttachmentRows({ sql, orgId, ready, planDefaults: config.planDefaults }),
              objects: backend.objects,
              orgId,
              prefix: backend.prefix,
          })
        : undefined;
