import type { GatewayRoute } from './gateway-route.js';
import { jiraRoute } from './routes/jira.js';
import { linearRoute } from './routes/linear.js';

/** The routes the process serves. Each later gateway issue adds its route here, one import and one entry. */
export const GATEWAY_ROUTES: readonly GatewayRoute[] = [jiraRoute, linearRoute];
