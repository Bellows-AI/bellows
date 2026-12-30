import {
    MAX_RESULT_ARTIFACTS,
    MAX_RESULT_BYTES,
    MAX_RESULT_SUMMARY_CHARS,
    REQUEST_RESULT_STATES,
    REQUEST_RESULT_STATUSES,
    RESULT_SCHEMA_V1,
} from '@factory-ai/core/contract';
import { z } from 'zod';
import { DATA_NOT_INSTRUCTIONS } from './artifacts.js';
import { defineTool, READ_ONLY, WRITES } from '../tool.js';

const SubmittedSchema = z.object({ schema: z.string(), claimSeq: z.number().int(), size: z.number().int() });

export const submitResult = defineTool({
    name: 'submit_result',
    description: `Submit the typed result of the request you are working on, from your own running task: a \`${RESULT_SCHEMA_V1}\` with a summary, the artifact versions that carry the work and free structured data (put a judgment in the summary or in the data), at most ${MAX_RESULT_BYTES} bytes. The task that asked reads it with read_result once your run has ended. Calling it again replaces your earlier submission while you run; once you end, the last one stands. A payload that is wrong is refused with the reason, so you can fix it and submit again. Nothing requires it: a request that ends without one still shows the summary of the run that ended it.`,
    scope: 'factory:write',
    routes: [['POST', '/api/results']],
    annotations: WRITES,
    input: z.object({
        summary: z.string().min(1).max(MAX_RESULT_SUMMARY_CHARS).describe('What you did and found, as text.'),
        artifacts: z
            .array(z.uuid())
            .max(MAX_RESULT_ARTIFACTS)
            .optional()
            .describe('Ids of artifact versions your thread published or was granted; any other is refused.'),
        data: z
            .record(z.string(), z.unknown())
            .optional()
            .describe('Structured data for the reader, as a JSON object.'),
    }),
    output: SubmittedSchema,
    run: (fields, ctx) =>
        ctx.call(
            { method: 'POST', url: '/api/results', body: { schema: RESULT_SCHEMA_V1, payload: fields } },
            SubmittedSchema,
            (data) => `submitted a ${data.schema} result (${data.size} bytes)`
        ),
});

const ReadResultSchema = z.object({
    requestId: z.string(),
    state: z.enum(['pending', ...REQUEST_RESULT_STATES]),
    submitted: z.boolean(),
    jobId: z.string().nullable(),
    claimSeq: z.number().int().nullable(),
    status: z.enum(REQUEST_RESULT_STATUSES).nullable(),
    reason: z.literal('internal').nullable(),
    schema: z.string().nullable(),
    payload: z.record(z.string(), z.unknown()).nullable(),
    summary: z.string().nullable(),
    createdAt: z.string().nullable(),
    notice: z.string(),
});

/** What the text says of the answer: a write that failed is not "nothing submitted". */
const answerOf = (data: z.infer<typeof ReadResultSchema>): string => {
    if (data.submitted) return 'submitted';
    return data.reason === 'internal' ? 'the answer could not be stored' : 'nothing submitted';
};

export const readResult = defineTool({
    name: 'read_result',
    description: `Read the final result of one request: the id create_task, follow_up_task, retry_task or start_subtask returned. \`pending\` until the request is over, then the one answer it has, whatever was asked after it. \`submitted\` says whether a run handed an answer over (\`payload\`). When none did, \`summary\` is the summary of the newest run that has an agent, the text get_task_result shows, and not an answer the run submitted; it is null when the run left none. \`status\` is how the run ended. You may read requests made in your own thread or by tasks you started; the id of a later run of a request is refused and names the request. ${DATA_NOT_INSTRUCTIONS}`,
    scope: 'factory:read',
    routes: [['GET', '/api/requests/:id/result']],
    annotations: READ_ONLY,
    input: z.object({ requestId: z.uuid().describe('The id the create, follow-up or retry returned.') }),
    output: ReadResultSchema,
    run: ({ requestId }, ctx) =>
        ctx.call(
            { method: 'GET', url: `/api/requests/${encodeURIComponent(requestId)}/result` },
            ReadResultSchema,
            (data) =>
                data.state === 'pending'
                    ? `request ${data.requestId} is not over yet`
                    : `request ${data.requestId}: ${answerOf(data)}, run ${data.status}. ${data.notice}\n\n${JSON.stringify(data.submitted ? data.payload : { summary: data.summary })}`
        ),
});
