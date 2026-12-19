import type { GatewayRoute } from './gateway-route.js';
import { anthropicRoute } from './routes/anthropic.js';
import { bellowsRoute } from './routes/bellows.js';
import { gitRoute } from './routes/git.js';
import { githubRoute } from './routes/github.js';
import { jiraRoute } from './routes/jira.js';
import { linearRoute } from './routes/linear.js';
import { openaiRoute } from './routes/openai.js';

/** The routes the process serves. Each later gateway issue adds its route here, one import and one entry. */
export const GATEWAY_ROUTES: readonly GatewayRoute[] = [
    anthropicRoute,
    bellowsRoute,
    gitRoute,
    githubRoute,
    jiraRoute,
    linearRoute,
    openaiRoute,
];
