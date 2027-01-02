import { createPullRequestClient } from '../../github/pull-request-write.js';
import type { OrgStoreContext } from './context.js';

/** The pull-request write client over the org's GitHub App installation (absent offline or uninstalled). */
export const pullRequestWriteStores = ({ config, tokens }: OrgStoreContext) => ({
    pullRequestWrites:
        config.github.mode !== 'none' && tokens
            ? createPullRequestClient({ apiUrl: config.github.apiUrl, tokens })
            : undefined,
});
