import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * What a change to one job store slice selects under `npm run test:changed -- --db`, on the real tree: the DB suites
 * that value-reach the slice, not every suite that builds the composed store. In-process (a directory walk, no git).
 */
const SCRIPT = new URL('../../scripts/test-changed.mjs', import.meta.url).href;
interface DbPlanInput {
    changed: string[];
    dbTests: string[];
    namedByDb: (names: string[]) => string[];
    namedInSource: (names: string[]) => string[];
    importers: (files: string[]) => string[];
}
const { planDb, reverseImports } = (await import(/* @vite-ignore */ SCRIPT)) as {
    planDb: (input: DbPlanInput) => { full: string[] } | { tests: string[] };
    reverseImports: (texts: Record<string, string>, options?: { valueOnly?: boolean }) => (files: string[]) => string[];
};

const ROOT = new URL('../../', import.meta.url).pathname;
const SLICE = 'server/src/db/jobs/job-store-claim.ts';
const COMPOSED = 'server/src/db/jobs/job-store.ts';
const DB_ROOT = 'server/test-db';
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'artifacts', 'coverage']);

/**
 * The whole-store suites: each builds the composed store or the org runtime (`createJobStore` reached through
 * `orgs.ts`) because it pins the composition, not a slice. They reach a slice only through `job-store.ts`, so a slice
 * change selects them; a new one is listed here on purpose.
 */
const WHOLE_STORE_SUITES = [
    'server/test-db/cli.oauth-login.test.ts',
    'server/test-db/cli.scripting.test.ts',
    'server/test-db/driver-client.test.ts',
    'server/test-db/driver-credentials.test.ts',
    'server/test-db/mcp.attachment-handoff.test.ts',
    'server/test-db/mcp.tools-batch.test.ts',
    'server/test-db/mcp.tools-jobs.test.ts',
    'server/test-db/mcp.tools-write.test.ts',
    'server/test-db/notification-subscriptions.routes.test.ts',
    'server/test-db/notification-workspace-subscriptions.routes.test.ts',
    'server/test-db/operator-routes.test.ts',
    'server/test-db/org-erasure-script.test.ts',
    'server/test-db/org-export.test.ts',
    'server/test-db/otel.claim.test.ts',
    'server/test-db/otel.trace-join.test.ts',
    'server/test-db/provider-connection-availability.test.ts',
    'server/test-db/provider-connection-move.test.ts',
    'server/test-db/provider-connections.routes.test.ts',
    'server/test-db/provider-key-rejected.test.ts',
    'server/test-db/provider-setup.routes.test.ts',
    'server/test-db/routes.oauth-api-audience.test.ts',
    'server/test-db/shutdown.test.ts',
];

/** Every TypeScript file under `dir`, whatever its depth: the closure is walked, not a fixed set of directories. */
const readTree = (dir: string): [string, string][] =>
    readdirSync(`${ROOT}${dir}`, { withFileTypes: true }).flatMap((entry) => {
        const path = dir === '' ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory())
            return SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.') ? [] : readTree(path);
        return /\.tsx?$/.test(entry.name) ? [[path, readFileSync(`${ROOT}${path}`, 'utf8')] as [string, string]] : [];
    });

const texts = Object.fromEntries(readTree(''));
const dbTests = Object.keys(texts)
    .filter((file) => file.startsWith(`${DB_ROOT}/`) && file.endsWith('.test.ts'))
    .sort();

/** The DB suites `planDb` selects for a change to `file`, through the real import graph. */
const selected = (file: string): string[] => {
    const plan = planDb({
        changed: [file],
        dbTests,
        namedByDb: (names) =>
            Object.keys(texts).filter(
                (path) => path.startsWith(`${DB_ROOT}/`) && names.some((name) => texts[path]?.includes(name))
            ),
        namedInSource: () => [],
        importers: reverseImports(texts, { valueOnly: true }),
    });
    if (!('tests' in plan)) throw new Error(`${file} widened to the whole DB suite: ${plan.full.join('; ')}`);
    return plan.tests;
};

/** The suites whose value closure holds `file` with the composed store taken out of the graph. */
const reachingWithoutComposed = (file: string): string[] => {
    const { [COMPOSED]: _composed, ...rest } = texts;
    const reached = new Set(reverseImports(rest, { valueOnly: true })([file]));
    return dbTests.filter((suite) => reached.has(suite));
};

describe('a job store slice change under test:changed --db', () => {
    it('reads every package, not only server', () => {
        expect(texts[SLICE]).toBeDefined();
        expect(texts[COMPOSED]).toBeDefined();
        expect(texts['e2e/fixtures/threads.ts']).toBeDefined();
        expect(dbTests.length).toBeGreaterThan(150);
    });

    it('selects the suites whose value closure holds the claim slice, plus the whole-store suites', () => {
        expect(selected(SLICE)).toEqual(
            [...new Set([...reachingWithoutComposed(SLICE), ...WHOLE_STORE_SUITES])].sort()
        );
    });

    it('lists only suites that reach the claim slice through the composed store alone', () => {
        const direct = new Set(reachingWithoutComposed(SLICE));
        const viaComposed = new Set(reverseImports(texts, { valueOnly: true })([COMPOSED]));
        for (const suite of WHOLE_STORE_SUITES) {
            expect(viaComposed.has(suite), `${suite} does not reach job-store.ts`).toBe(true);
            expect(direct.has(suite), `${suite} reaches the slice itself: drop it from the list`).toBe(false);
        }
    });

    // Exceed-only ceilings, each set to the measured reach (a new DB suite that reaches a slice raises it; a suite that
    // stops reaching it lets it fall): claim 128, reviews 44, and 142 for run-control, conclusions and worker. Claim
    // sits near half the DB suites because most suites run claims (a job is claimed to run) and some build the composed
    // store or the org runtime. Run control, conclusions and worker stay high because claim value-imports them, and
    // conclusions imports worker. The agent-bot suites (181) added one suite to each and the three agent reply suites (183) three more, the agent invoke suites (184) two more, and the linked follow-up suites (186) three more, and the agent provenance suite one more, and the gateway token suites one more, and the gateway lifecycle suite one more, and the gateway anthropic route suite one more, and the gateway connection routes suite one more, and the gateway organization model key suite one more, and the gateway openai route suite one more, and the null-executor claim model route suite one more, and the replay isolation suite one more.
    it.each([
        ['claim', 129],
        ['reviews', 44],
        ['run-control', 143],
        ['conclusions', 143],
        ['worker', 143],
    ])('a %s change selects at most %i DB suites', (slice, ceiling) => {
        expect(selected(`server/src/db/jobs/job-store-${slice}.ts`).length).toBeLessThanOrEqual(ceiling);
    });
});
