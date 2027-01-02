import { AGENT_INVOKE_ERROR_CODES } from './error-codes/agent-invoke.js';
import { AGENTS_ERROR_CODES } from './error-codes/agents.js';
import { AGENT_TOKEN_ERROR_CODES } from './error-codes/agent-tokens.js';
import { AGENT_TRIGGER_ERROR_CODES } from './error-codes/agent-trigger.js';
import { ARTIFACTS_ERROR_CODES } from './error-codes/artifacts.js';
import { ATTACHMENTS_ERROR_CODES } from './error-codes/attachments.js';
import { COMMON_ERROR_CODES } from './error-codes/common.js';
import { CONNECTIONS_ERROR_CODES } from './error-codes/connections.js';
import { ENV_ERROR_CODES } from './error-codes/env.js';
import { EXECUTORS_ERROR_CODES } from './error-codes/executors.js';
import { JOBS_ERROR_CODES } from './error-codes/jobs.js';
import { ORGS_ERROR_CODES } from './error-codes/orgs.js';
import { PULL_REQUEST_ERROR_CODES } from './error-codes/pull-request.js';
import { REPLAYS_ERROR_CODES } from './error-codes/replays.js';
import { REQUEST_RESULTS_ERROR_CODES } from './error-codes/request-results.js';
import { SKILLS_ERROR_CODES } from './error-codes/skills.js';
import { TASK_WAITS_ERROR_CODES } from './error-codes/task-waits.js';

/**
 * The machine-readable `code` every API refusal carries next to its human `error` message.
 *
 * Clients branch on these (web/src/pages/OnboardingPage.tsx), so a code is a wire contract: rename
 * one only together with every reader. lint/no-shared-literals.grit bans the raw spelling outside
 * the domain files under core/src/error-codes/ and tests.
 */
export const ERROR_CODES = {
    ...AGENT_INVOKE_ERROR_CODES,
    ...AGENTS_ERROR_CODES,
    ...AGENT_TRIGGER_ERROR_CODES,
    ...AGENT_TOKEN_ERROR_CODES,
    ...ARTIFACTS_ERROR_CODES,
    ...ATTACHMENTS_ERROR_CODES,
    ...COMMON_ERROR_CODES,
    ...CONNECTIONS_ERROR_CODES,
    ...ENV_ERROR_CODES,
    ...EXECUTORS_ERROR_CODES,
    ...JOBS_ERROR_CODES,
    ...ORGS_ERROR_CODES,
    ...PULL_REQUEST_ERROR_CODES,
    ...REPLAYS_ERROR_CODES,
    ...REQUEST_RESULTS_ERROR_CODES,
    ...SKILLS_ERROR_CODES,
    ...TASK_WAITS_ERROR_CODES,
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
