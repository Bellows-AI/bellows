import {
    connectionSelectionRefusal,
    type ExecutorScope,
    type ExecutorType,
    ORG_SCOPE,
    type ProviderConnectionMeta,
} from '@factory-ai/core/contract';

/**
 * The executor editor's connection rule, pure (docs/workspace.md): the selection rule is core's shared
 * `connectionSelectionRefusal` — the server runs the same one, so nothing here decides what is allowed; it only lets
 * the dialog say so before Save.
 */

/** The stand-in owner the shared selection rule compares the member's own connections against. */
const SELF = 'self';

/** Why the shared selection rule refuses `connection` for an executor of this scope and agent, or null when it is offered. */
export function connectionRefusal(
    connection: ProviderConnectionMeta,
    scope: ExecutorScope,
    agent: ExecutorType
): string | null {
    return (
        connectionSelectionRefusal({
            connection: {
                provider: connection.provider,
                scope: connection.scope,
                ownerId: connection.scope === 'personal' ? SELF : null,
            },
            owner: scope === ORG_SCOPE ? null : SELF,
            agentType: agent,
        })?.message ?? null
    );
}
