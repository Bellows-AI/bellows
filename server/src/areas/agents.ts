import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { agentConnectionRoutes } from '../routes/agent-connections.js';
import { agentRoutes } from '../routes/agents.js';

export async function registerAgentsArea(app: FastifyInstance, { orgs }: Pick<AppDeps, 'orgs'>): Promise<void> {
    await app.register(agentRoutes({ orgs }));
    await app.register(agentConnectionRoutes({ orgs }));
}
