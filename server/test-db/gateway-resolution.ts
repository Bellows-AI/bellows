import pino from 'pino';
import type { Sql } from 'postgres';
import type { GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import type { ResolvedClaimExecutor } from '../src/db/jobs/job-store-claim-executor.js';
import { resolveAttemptExecutor } from '../src/gateway/model-credential.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import { GATEWAY_TEST_CONFIG, GATEWAY_TEST_INTEGRATIONS } from '../test/helpers-gateway.js';

/** What the gateway resolves for a claimed task's attempt: the claim's own resolution, keys included. */
export async function resolvedForClaim(
    sql: Sql,
    secrets: SecretStore,
    orgId: string,
    claim: { id: string } | null | undefined
): Promise<ResolvedClaimExecutor> {
    if (!claim) throw new Error('resolvedForClaim: no claim');
    const [row] = await sql<
        { root_job_id: string; claim_seq: string | number; execution_user_id: string | null; repo: string | null }[]
    >`select root_job_id, claim_seq, execution_user_id, repo from job where org_id = ${orgId} and id = ${claim.id}`;
    if (row === undefined) throw new Error('the claimed row is gone');
    const attempt: GatewayAttempt = {
        ok: true,
        orgId,
        jobId: claim.id,
        rootJobId: row.root_job_id,
        repo: row.repo,
        rootRepo: row.repo,
        executionUserId: row.execution_user_id,
        claimSeq: Number(row.claim_seq),
        review: false,
        isReplay: false,
        readOnlyRun: false,
        delegation: true,
        agent: false,
        subtask: false,
    };
    return resolveAttemptExecutor(
        {
            sql,
            secrets,
            log: pino({ level: 'silent' }),
            config: GATEWAY_TEST_CONFIG,
            integrations: GATEWAY_TEST_INTEGRATIONS,
        },
        attempt
    );
}
