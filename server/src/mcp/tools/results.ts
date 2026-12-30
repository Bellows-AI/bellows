import {
    MAX_RESULT_ARTIFACTS,
    MAX_RESULT_BYTES,
    MAX_RESULT_SUMMARY_CHARS,
    RESULT_SCHEMA_V1,
    RESULT_VERDICTS,
} from '@factory-ai/core/contract';
import { z } from 'zod';
import { defineTool, WRITES } from '../tool.js';

const SubmittedSchema = z.object({ schema: z.string(), claimSeq: z.number().int(), size: z.number().int() });

export const submitResult = defineTool({
    name: 'submit_result',
    description: `Submit the typed result of the request you are working on, from your own running task: a \`${RESULT_SCHEMA_V1}\` with a summary, an optional verdict, the artifact versions that carry the work and free structured data, at most ${MAX_RESULT_BYTES} bytes. The task that asked reads it with read_result once your run has ended. Calling it again replaces your earlier submission while you run; once you end, the last one stands. A payload that is wrong is refused with the reason, so you can fix it and submit again. A request that requires a result and ends without one is a visible contract error, though the run itself stays succeeded.`,
    scope: 'factory:write',
    routes: [['POST', '/api/results']],
    annotations: WRITES,
    input: z.object({
        summary: z.string().min(1).max(MAX_RESULT_SUMMARY_CHARS).describe('What you did and found, as text.'),
        verdict: z
            .enum(RESULT_VERDICTS)
            .optional()
            .describe('Only when the request asked for a judgment: approved, or changes_requested.'),
        artifacts: z
            .array(z.uuid())
            .max(MAX_RESULT_ARTIFACTS)
            .optional()
            .describe('Ids of artifact versions your thread published or was granted; any other is refused.'),
        data: z.record(z.string(), z.unknown()).optional().describe('Structured data for the reader, as a JSON object.'),
    }),
    output: SubmittedSchema,
    run: (fields, ctx) =>
        ctx.call(
            { method: 'POST', url: '/api/results', body: { schema: RESULT_SCHEMA_V1, payload: fields } },
            SubmittedSchema,
            (data) => `submitted a ${data.schema} result (${data.size} bytes)`
        ),
});
