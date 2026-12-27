import { describe, expect, it } from 'vitest';
import type { InstallationAccount } from '../src/auth/github.js';
import { createMembershipReader, type MembershipVerdict } from '../src/auth/membership.js';
import { createReachableInstallations } from '../src/auth/reachable-installations.js';

const WHO = { githubUserId: 4242, login: 'octocat', displayName: null, avatarUrl: null };
const ACTIVE: MembershipVerdict = { kind: 'active', owner: false };
const NOT_MEMBER: MembershipVerdict = { kind: 'not-member' };
const UNKNOWN: MembershipVerdict = { kind: 'unknown', reason: 'membership read answered 403' };

const org = (id: string): InstallationAccount => ({
    id,
    account: `org-${id}`,
    accountType: 'Organization',
    accountId: Number(id),
});
const user = (id: string, accountId: number): InstallationAccount => ({
    id,
    account: `user-${id}`,
    accountType: 'User',
    accountId,
});

/** A decision over `all`, each organization answering `verdicts[id]`; `asked` records who was read. */
function rig(all: InstallationAccount[], verdicts: Record<string, MembershipVerdict> = {}, budgetMs?: number) {
    const asked: string[] = [];
    const load = { now: 0, peak: 0 };
    const reachable = createReachableInstallations({
        list: async () => all,
        reader: {
            read: async (target) => {
                asked.push(target.org.id);
                load.now += 1;
                load.peak = Math.max(load.peak, load.now);
                await new Promise((resolve) => setTimeout(resolve, 5));
                load.now -= 1;
                return verdicts[target.org.id] ?? ACTIVE;
            },
        },
        ...(budgetMs === undefined ? {} : { budgetMs }),
    });
    const idsFor = async (stored: string[] = []) => (await reachable(WHO, stored)).map((install) => install.id);
    return { asked, load, idsFor };
}

describe('the installations a sign-in may use', () => {
    it('reports an organization only to its active members', async () => {
        const { idsFor } = rig([org('1'), org('2')], { '2': NOT_MEMBER });
        expect(await idsFor(['2'])).toEqual(['1']);
    });

    it('reports a user installation only to the account it is on, asking GitHub nothing', async () => {
        const requests: string[] = [];
        const reachable = createReachableInstallations({
            list: async () => [user('1', WHO.githubUserId), user('2', 7)],
            reader: createMembershipReader({
                apiUrl: 'https://api.github.test',
                tokenFor: async () => 'ghs_installation',
                fetchFn: (async (input: string | URL | Request) => {
                    requests.push(String(input));
                    return new Response('{}');
                }) as typeof fetch,
            }),
        });
        expect((await reachable(WHO, ['2'])).map((install) => install.id)).toEqual(['1']);
        expect(requests).toEqual([]);
    });

    it('keeps an unconfirmed installation the account holds and offers no other', async () => {
        const { idsFor } = rig([org('1'), org('2')], { '1': UNKNOWN, '2': UNKNOWN });
        expect(await idsFor(['1'])).toEqual(['1']);
    });

    it('asks ten installations at a time', async () => {
        const { asked, load, idsFor } = rig(Array.from({ length: 25 }, (_, i) => org(String(i + 1))));
        expect(await idsFor()).toHaveLength(25);
        expect(asked).toHaveLength(25);
        expect(load.peak).toBe(10);
    });

    it('treats an installation it had no time to ask about as unconfirmed', async () => {
        const all = Array.from({ length: 11 }, (_, i) => org(String(i + 1)));
        const { asked, idsFor } = rig(all, {}, 1);
        const ids = await idsFor(['11']);
        expect(asked).not.toContain('11');
        expect(ids).toContain('11');
    });

    it('rejects when the list cannot be read', async () => {
        const reachable = createReachableInstallations({
            list: () => Promise.reject(new Error('installation list failed with 502')),
            reader: { read: async () => ACTIVE },
        });
        await expect(reachable(WHO, ['1'])).rejects.toThrow('installation list failed with 502');
    });
});
