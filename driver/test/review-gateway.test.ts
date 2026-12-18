import { describe, expect, it } from 'vitest';
import type { ReviewClaim } from '../src/board/board.js';
import { RESERVED_ENV_NAMES } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { reviewStepEnv } from '../src/runner-plan/review-step.js';

const ROOT = '55555555-5555-4555-8555-555555555555';
const USER = '44444444-4444-4444-8444-444444444444';
const GATEWAY = 'http://gateway:8081';
const SESSION = { id: 'sess-1', resume: false };
const config = (gatewayUrl: string | null) => ({ ...loadDriverConfig({}), gatewayUrl });
const claude = {
    id: '66666666-6666-4666-8666-666666666666',
    ingestToken: '99999999-9999-4999-8999-999999999999',
    rootJobId: ROOT,
    command: 'review the work',
    rootCommand: 'review the work',
    executorType: 'claude-code',
    masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
    resumeSessionId: null,
    userId: USER,
    workspacePath: `bellows/${USER}`,
    repo: 'example-org/example-repo',
    env: {},
    gatewayToken: 'gwt_review',
    reviewRun: { profile: 'security', ref: `refs/factory/review/${ROOT}/sec-1`, timeoutMinutes: 5 },
} as unknown as ReviewClaim;

describe('the review step gateway pair', () => {
    it("names the review's own gateway pair in a Claude Code review step, and only when both exist", () => {
        const step = reviewStepEnv({ config: config(GATEWAY) }, claude, SESSION);
        expect(step?.env).toMatchObject({
            FACTORY_REVIEW_GATEWAY_URL: GATEWAY,
            FACTORY_REVIEW_GATEWAY_TOKEN: 'gwt_review',
        });
        const others = [
            reviewStepEnv({ config: config(null) }, claude, SESSION),
            reviewStepEnv(
                { config: config(GATEWAY) },
                { ...claude, gatewayToken: undefined } as unknown as ReviewClaim,
                SESSION
            ),
            reviewStepEnv(
                { config: config(GATEWAY) },
                { ...claude, executorType: 'opencode' } as unknown as ReviewClaim,
                { ...SESSION, resume: true }
            ),
        ];
        for (const other of others) {
            expect(other?.env).not.toHaveProperty('FACTORY_REVIEW_GATEWAY_URL');
            expect(other?.env).not.toHaveProperty('FACTORY_REVIEW_GATEWAY_TOKEN');
        }
    });

    it('reserves both review gateway names against member env', () => {
        expect(RESERVED_ENV_NAMES).toEqual(
            expect.arrayContaining(['FACTORY_REVIEW_GATEWAY_URL', 'FACTORY_REVIEW_GATEWAY_TOKEN'])
        );
    });
});
