import { createEnvVarStore } from '../../db/env-var-store.js';
import type { OrgStoreContext } from './context.js';

/** The org's environment variables. */
export const envStores = ({ sql, orgId, ready, secrets, secretLog }: OrgStoreContext) => ({
    envVars: createEnvVarStore({ sql, orgId, ready, secrets, secretLog }),
});
