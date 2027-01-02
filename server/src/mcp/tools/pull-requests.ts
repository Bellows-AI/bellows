import { MAX_PR_BODY_CHARS, MAX_PR_TITLE_CHARS, PR_PUBLISH_ACTIONS } from '@factory-ai/core/contract';
import { z } from 'zod';
import { defineTool, WRITES } from '../tool.js';

const PublishedSchema = z.object({
    number: z.number().int(),
    url: z.string(),
    action: z.enum(PR_PUBLISH_ACTIONS),
});

export const publishPullRequest = defineTool({
    name: 'publish_pull_request',
    description: `Open the pull request of your own task branch with the title and body you wrote, from your own running repository task. Push the branch with git push first. If the branch already has an open pull request, its title and body are replaced and no second one is opened; \`draft\` applies only when one is opened. The repository, head branch and base branch are the task's own and cannot be named. Answers the pull request's number, url, and whether it was created or updated. Errors tell apart: branch not pushed, no commits beyond the base, a GitHub App without pull request write access, a rate limit, and GitHub unavailable (nothing is created unless the answer says so; calling again never opens a second).`,
    scope: 'factory:write',
    routes: [['POST', '/api/pull-requests']],
    annotations: WRITES,
    input: z
        .object({
            title: z.string().min(1).max(MAX_PR_TITLE_CHARS).describe('The pull request title.'),
            body: z.string().min(1).max(MAX_PR_BODY_CHARS).describe('The pull request description, as markdown.'),
            draft: z
                .boolean()
                .optional()
                .describe('Open it as a draft (default false). Ignored when one is already open.'),
        })
        .strict(),
    output: PublishedSchema,
    run: (fields, ctx) =>
        ctx.call(
            { method: 'POST', url: '/api/pull-requests', body: fields },
            PublishedSchema,
            (data) => `${data.action} pull request #${data.number}: ${data.url}`
        ),
});
