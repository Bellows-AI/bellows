import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { auditRoutes } from '../routes/audit.js';
import { operatorRoutes } from '../routes/operator.js';
import { operatorDriverCredentialRoutes } from '../routes/operator-driver-credentials.js';
import { operatorInviteRoutes } from '../routes/operator-invites.js';
import { orgMemberRoutes } from '../routes/org-members.js';

/**
 * The member roster and its role writes (issue 410), the organization's audit log export and the operator's org status
 * surface (OPERATOR_GITHUB_IDS decides in the auth hook): the person-shaped surface over the account store, so present
 * only where there are accounts.
 */
export async function registerOperatorArea(
    app: FastifyInstance,
    {
        config,
        auth,
        githubRoster,
        driverCredentials,
    }: Pick<AppDeps, 'config' | 'auth' | 'githubRoster' | 'driverCredentials'>
): Promise<void> {
    if (!auth) return;
    await app.register(orgMemberRoutes({ store: auth, roster: githubRoster, auth: config.auth }));
    await app.register(auditRoutes({ store: auth }));
    await app.register(operatorRoutes({ store: auth }));
    await app.register(operatorInviteRoutes({ store: auth, auth: config.auth }));
    await app.register(operatorDriverCredentialRoutes({ credentials: driverCredentials }));
}
