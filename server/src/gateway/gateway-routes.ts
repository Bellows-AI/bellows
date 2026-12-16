import type { GatewayRoute } from './gateway-route.js';
import { anthropicRoute } from './routes/anthropic.js';
import { gitRoute } from './routes/git.js';

/** The routes the process serves. Each later gateway issue adds its route here, one import and one entry. */
export const GATEWAY_ROUTES: readonly GatewayRoute[] = [anthropicRoute, gitRoute];
