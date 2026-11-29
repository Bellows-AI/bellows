import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import type { TestUser } from './harness.js';

/** Accounts, organizations and generated identities for the db suites. Each is the verbatim body the suites used to copy; a suite with a genuinely different shape keeps its own. */

/**
 * Turns a slice of a uuid into a plausible github id — hex digits, parsed as base 16 — never one
 * already handed out in this process: a 32-bit draw can repeat, and a repeat is a duplicate key.
 */
const HEX_RADIX = 16;
const UUID_HEX_SLICE_LENGTH = 8;
const issuedGithubIds = new Set<number>();
export const randomGithubId = (): number => {
    let id: number;
    do {
        id = Number.parseInt(randomUUID().slice(0, UUID_HEX_SLICE_LENGTH), HEX_RADIX);
    } while (issuedGithubIds.has(id));
    issuedGithubIds.add(id);
    return id;
};

/**
 * A generated identity for `useTestDb({ users })`, never a literal: integration tests do not
 * hardcode ids, and a random one cannot collide with a real backfilled user the way a memorable
 * constant eventually would.
 */
export const testUser = (login: string): TestUser => ({ id: randomUUID(), githubUserId: randomGithubId(), login });

/** A generated org id for `useTestDb({ orgs })` — numeric, because a real org id is an installation id. */
export const testOrg = (): string => String(randomGithubId());

/** Upserts an account by github id and answers its row id. */
export const account = async (sql: Sql, githubUserId: number, login: string): Promise<string> => {
    const [row] = await sql<{ id: string }[]>`
        insert into app_user (github_user_id, github_login) values (${githubUserId}, ${login})
        on conflict (github_user_id) do update set github_login = excluded.github_login
        returning id
    `;
    return row!.id;
};
