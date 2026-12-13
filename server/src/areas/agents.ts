import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { agentConnectionRoutes } from '../routes/agent-connections.js';
import { agentInvokeRoutes } from '../routes/agent-invoke.js';
import { agentTriggerRoutes } from '../routes/agent-triggers.js';
import { agentRoutes } from '../routes/agents.js';

export async function registerAgentsArea(
    app: FastifyInstance,
    { config, orgs }: Pick<AppDeps, 'config' | 'orgs'>
): Promise<void> {
    await app.register(agentRoutes({ orgs }));
    await app.register(agentConnectionRoutes({ orgs }));
    await app.register(agentInvokeRoutes({ orgs, publicUrl: config.integrations.callbackOrigin }));
    await app.register(agentTriggerRoutes({ orgs }));
}
