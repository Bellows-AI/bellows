import {
    TASK_WAIT_ALL,
    TASK_WAIT_DEFAULT_SECONDS,
    TASK_WAIT_MAX_REQUESTS,
    TASK_WAIT_MAX_SECONDS,
    TASK_WAIT_MIN_SECONDS,
    TASK_WAIT_MODES,
} from '@factory-ai/core/contract';
import { z } from 'zod';
import { defineTool, WRITES } from '../tool.js';

const AnswerSchema = z.object({
    requestId: z.string(),
    taskId: z.string().nullable(),
    answered: z.boolean(),
    status: z.enum(['succeeded', 'failed', 'dead', 'stopped']).nullable(),
    state: z.enum(['submitted', 'none', 'removed']).nullable(),
});

const RegisteredSchema = z.object({
    result: z.enum(['satisfied', 'waiting']),
    waitId: z.string().optional(),
    deadlineAt: z.string().optional(),
    mode: z.enum(TASK_WAIT_MODES),
    answered: z.number().int(),
    expected: z.number().int(),
    answers: z.array(AnswerSchema),
});

export const awaitChildren = defineTool({
    name: 'await_children',
    description: `Be started again when requests you made are answered: \`all\` of them (default), \`any\` one, or when \`timeoutSeconds\` pass (${TASK_WAIT_MIN_SECONDS} to ${TASK_WAIT_MAX_SECONDS}, default ${TASK_WAIT_DEFAULT_SECONDS}), whichever comes first. Name the request ids create_task, follow_up_task or retry_task returned (1 to ${TASK_WAIT_MAX_REQUESTS} different ones, each the first run of a request your thread asked for; a subtask is waited for with wait_task). When the condition is already met it answers \`satisfied\` with the answers and stores nothing: go on in this run. Otherwise it answers \`waiting\`: end your turn now. You are started again with one follow-up that lists each request with its task, status and state, or "not answered yet"; read each answer with read_result. A request the wait does not name wakes you as usual, and one named that is answered later wakes you as usual. Your run ends as usual: its changes are published, and subtasks still running end with it. A new call replaces your pending wait. Stopping your task cancels it.`,
    scope: 'factory:write',
    routes: [['POST', '/api/waits']],
    annotations: WRITES,
    input: z.object({
        requestIds: z
            .array(z.uuid())
            .min(1)
            .max(TASK_WAIT_MAX_REQUESTS)
            .refine((ids) => new Set(ids).size === ids.length, 'requestIds must be different')
            .describe('The ids the create, follow-up or retry returned.'),
        mode: z
            .enum(TASK_WAIT_MODES)
            .optional()
            .describe(`\`${TASK_WAIT_ALL}\` (default): every request answered. \`any\`: the first.`),
        timeoutSeconds: z
            .number()
            .int()
            .min(TASK_WAIT_MIN_SECONDS)
            .max(TASK_WAIT_MAX_SECONDS)
            .optional()
            .describe(`Seconds until you are started again at the latest, default ${TASK_WAIT_DEFAULT_SECONDS}.`),
    }),
    output: RegisteredSchema,
    run: (fields, ctx) =>
        ctx.call({ method: 'POST', url: '/api/waits', body: fields }, RegisteredSchema, (data) =>
            data.result === 'satisfied'
                ? `${data.answered} of ${data.expected} requests are answered: go on, nothing was stored`
                : `waiting for ${data.answered}/${data.expected} answered (${data.mode}), until ${data.deadlineAt}: end your turn now, you will be started again with the results`
        ),
});
