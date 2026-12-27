import { logger } from '../log.js';
import type { GitHubIdentity, InstallationAccount, ReachableInstallations } from './github.js';
import type { MembershipReader, MembershipVerdict } from './membership.js';

const log = logger('auth');

/** Membership reads in flight at once for one sign-in. */
const CHECKS_AT_ONCE = 10;
/** The budget for all of one sign-in's membership reads; an installation not asked by then is `unknown`. */
const CHECK_BUDGET_MS = 20_000;

/** GitHub's answer for one installation: a user account's is its owner's alone, an organization's its active members'. */
async function verdictFor(
    install: InstallationAccount,
    who: GitHubIdentity,
    reader: Pick<MembershipReader, 'read'>,
    signal: AbortSignal
): Promise<MembershipVerdict> {
    // A user installation is decided without asking GitHub (membership.ts), so a spent budget does not concern it.
    if (signal.aborted && install.accountType !== 'User')
        return { kind: 'unknown', reason: 'sign-in membership budget spent' };
    return reader.read(
        {
            org: {
                id: install.id,
                login: install.account ?? install.id,
                accountType: install.accountType ?? null,
                accountId: install.accountId ?? null,
            },
            user: { githubUserId: who.githubUserId, login: who.login },
        },
        signal
    );
}

/**
 * The installations a signing-in account may use, decided with the App's own credentials (docs/auth.md): every
 * installation of the App whose account is this person, or whose organization confirms them as an active member.
 * An `unknown` answer changes nothing: the installation is kept when the account already holds it (`stored`) and
 * not offered when it does not. A failed list rejects, so the sign-in fails and no membership ends.
 */
export function createReachableInstallations({
    list,
    reader,
    budgetMs = CHECK_BUDGET_MS,
}: {
    list: () => Promise<InstallationAccount[]>;
    reader: Pick<MembershipReader, 'read'>;
    budgetMs?: number;
}): ReachableInstallations {
    return async (who, stored) => {
        const all = await list();
        const signal = AbortSignal.timeout(budgetMs);
        const held = new Set(stored);
        const reachable: InstallationAccount[] = [];
        for (let start = 0; start < all.length; start += CHECKS_AT_ONCE) {
            const batch = all.slice(start, start + CHECKS_AT_ONCE);
            const verdicts = await Promise.all(batch.map((install) => verdictFor(install, who, reader, signal)));
            batch.forEach((install, i) => {
                const verdict = verdicts[i]!;
                if (verdict.kind === 'unknown') {
                    log.warn(
                        { installationId: install.id, reason: verdict.reason, kept: held.has(install.id) },
                        'sign-in could not confirm a membership'
                    );
                }
                if (verdict.kind === 'active' || (verdict.kind === 'unknown' && held.has(install.id))) {
                    reachable.push(install);
                }
            });
        }
        return reachable;
    };
}
