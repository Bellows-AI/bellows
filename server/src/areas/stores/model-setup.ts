import { createModelSetupStore } from '../../db/model-setup-store.js';
import { MAX_EXECUTORS_PER_ORG, MAX_EXECUTORS_PER_USER } from '../../routes/executor-fields.js';
import type { OrgStoreContext } from './context.js';

/** The model setup command: a connection, its executor and the default in one transaction. */
export const modelSetupStores = ({ sql, orgId, ready, secrets, secretLog }: OrgStoreContext) => ({
    modelSetup: createModelSetupStore({
        sql,
        orgId,
        ready,
        secrets,
        secretLog,
        executorLimits: { org: MAX_EXECUTORS_PER_ORG, personal: MAX_EXECUTORS_PER_USER },
    }),
});
