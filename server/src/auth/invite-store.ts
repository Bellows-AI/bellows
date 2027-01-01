import { randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import type { Gate } from './agent-token-store.js';
import { hashToken } from './session.js';

/** CSPRNG bytes minted into an invite, before base64url encoding. */
const TOKEN_BYTES = 32;
const INVITE = /^inv_[\w-]{43}$/;

export const isInviteToken = (token: string | undefined): token is string => token !== undefined && INVITE.test(token);
export const mintInviteToken = (): string => `inv_${randomBytes(TOKEN_BYTES).toString('base64url')}`;

export interface SignUpAttempt {
    githubUserId: number;
    /** Every installation GitHub reported for the account. */
    installationIds: readonly string[];
    /** The one-time invite the browser arrived with, if any. */
    invite: string | undefined;
}

export interface InviteStore {
    createInvite(token: string, createdBy: string, expiresAt: Date): Promise<void>;
    /**
     * Whether an invite-only board lets this GitHub account in: it has an account here, it reaches an organization
     * already here, or it holds an invite. An unused invite is bound to the account by this call, and only when
     * nothing else admits it, so a member opening somebody's link does not spend it.
     */
    admitSignUp(attempt: SignUpAttempt): Promise<boolean>;
}

export function buildInviteMethods(sql: Sql, gate: Gate): InviteStore {
    return {
        async createInvite(token, createdBy, expiresAt) {
            await gate();
            await sql`
                insert into signup_invite (token_hash, created_by, expires_at)
                values (${hashToken(token)}, ${createdBy}, ${expiresAt})
            `;
        },
        async admitSignUp({ githubUserId, installationIds, invite }) {
            await gate();
            const known = await sql`
                select 1 where exists (select 1 from app_user where github_user_id = ${githubUserId})
                    or exists (select 1 from organization where id = any(${[...installationIds]}::text[]))
                    or exists (select 1 from signup_invite where github_user_id = ${githubUserId})
            `;
            if (known.length > 0) return true;
            if (!isInviteToken(invite)) return false;
            // One conditional update, so two accounts racing the same link cannot both take it.
            const taken = await sql`
                update signup_invite set github_user_id = ${githubUserId}
                where token_hash = ${hashToken(invite)} and github_user_id is null and expires_at > now()
            `;
            return taken.count > 0;
        },
    };
}
