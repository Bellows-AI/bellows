import { describe, expect, it } from 'vitest';
import { MAX_PR_BODY_CHARS, MAX_PR_TITLE_CHARS } from '@factory-ai/core/contract';
import { mapResult } from '../src/mcp/result.js';
import { publishPullRequest } from '../src/mcp/tools/pull-requests.js';
import { requiredScopes } from '../src/mcp/registry.js';
import type { ToolContext } from '../src/mcp/tool.js';
import type { BridgeOutcome, BridgeRequest } from '../src/mcp/bridge.js';

const CODE_BRANCH_NOT_PUSHED = 'PR_BRANCH_NOT_PUSHED';

const ctxAnswering = (outcome: BridgeOutcome, seen: BridgeRequest[]): ToolContext => {
    return {
        call: async (request: BridgeRequest, schema: never, summarize: never) => {
            seen.push(request);
            return mapResult(outcome, schema, summarize);
        },
    } as unknown as ToolContext;
};
describe('publish_pull_request', () => {
    const input = publishPullRequest.input;

    it('takes a title, a body and a draft flag, and nothing that names a target', () => {
        expect(input.safeParse({ title: 't', body: 'b' }).success).toBe(true);
        expect(input.safeParse({ title: 't', body: 'b', draft: true }).success).toBe(true);
        for (const extra of ['repo', 'repository', 'head', 'branch', 'base']) {
            expect(input.safeParse({ title: 't', body: 'b', [extra]: 'x' }).success).toBe(false);
        }
    });

    it('refuses an empty or oversized title or body before any call', () => {
        expect(input.safeParse({ title: '', body: 'b' }).success).toBe(false);
        expect(input.safeParse({ title: 't', body: '' }).success).toBe(false);
        expect(input.safeParse({ title: 'x'.repeat(MAX_PR_TITLE_CHARS + 1), body: 'b' }).success).toBe(false);
        expect(input.safeParse({ title: 't', body: 'x'.repeat(MAX_PR_BODY_CHARS + 1) }).success).toBe(false);
    });

    it('needs the write scope and reaches only its own route', () => {
        expect(requiredScopes(publishPullRequest)).toEqual(['factory:write']);
        expect(publishPullRequest.routes).toEqual([['POST', '/api/pull-requests']]);
    });

    it('sends the fields as given and summarizes what happened', async () => {
        const seen: BridgeRequest[] = [];
        const tagged = await publishPullRequest.run(
            { title: 't', body: 'b', draft: true },
            ctxAnswering(
                {
                    kind: 'response',
                    status: 201,
                    body: { number: 4, url: 'https://github.test/p/4', action: 'created' },
                },
                seen
            )
        );
        expect(seen).toEqual([
            { method: 'POST', url: '/api/pull-requests', body: { title: 't', body: 'b', draft: true } },
        ]);
        expect(tagged.outcome).toBe('ok');
        expect(tagged.result.content[0]).toMatchObject({ text: 'created pull request #4: https://github.test/p/4' });
    });

    it('hands the agent the board’s code when the branch is not pushed, and is inconclusive on an outage', async () => {
        const refused = await publishPullRequest.run(
            { title: 't', body: 'b' },
            ctxAnswering(
                { kind: 'response', status: 409, body: { error: 'push first', code: CODE_BRANCH_NOT_PUSHED } },
                []
            )
        );
        expect(refused.outcome).toBe('refused');
        expect(refused.result.structuredContent).toMatchObject({ code: CODE_BRANCH_NOT_PUSHED });
        const down = await publishPullRequest.run(
            { title: 't', body: 'b' },
            ctxAnswering({ kind: 'inconclusive', reason: 'timeout' }, [])
        );
        expect(down.outcome).toBe('inconclusive');
    });
});
