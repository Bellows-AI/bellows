import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT, readLaneScript, readRepoFile } from './fixtures/repo-files.js';

/*
 * The credential canary's `helper-memory` surface: a provider token the Jira and Linear helpers hold in memory while a
 * request is in flight. The ratchet's semantics for the surface, the memory scan, the probe against stand-in helpers and
 * the stand-in board against the shipped helpers are pinned here; the docker lane (scripts/lanes/jobs/credential-canary.sh)
 * runs the same probe inside the real runner images.
 */
type Canaries = Record<string, string>;
interface Found {
    cls: string;
    surface: string;
}
interface Output {
    vantage: string;
    surfaces?: string[];
    found: Found[];
    inconclusive: string[];
}
interface Helper {
    cls: string;
    provider: string;
    command: string[];
}
interface Canary {
    RATCHET_FILE: string;
    MEMORY_HELPERS: Helper[];
    PROBE_ISSUE: string;
    plant: (runId: string) => Canaries;
    parseRatchet: (text: string) => string[];
    startMemoryBoard: (provider: string, canaries: Canaries) => Promise<{ origin: string; close: () => void }>;
    scanMemory: (procRoot: string, pid: number, needles: string[]) => Set<string>;
    probeMemory: (options: {
        canaries: Canaries;
        helpers?: Helper[];
        procRoot?: string;
        deadlineMs?: number;
    }) => Promise<{
        found: Found[];
        inconclusive: string[];
        reasons: string[];
    }>;
    verdicts: (outputs: Output[], ratchet: string[]) => string[];
}
const canary = (await import(pathToFileURL(join(ROOT, 'scripts/credential-canary.mjs')).href)) as Canary;
const RATCHET = canary.parseRatchet(readRepoFile(canary.RATCHET_FILE));
const canaries = canary.plant('memory');
const JIRA = 'jira-token helper-memory claude/tool';
const LINEAR = 'linear-token helper-memory claude/tool';
const memoryOutput = (found: string[], inconclusive: string[] = []): Output => ({
    vantage: 'claude/tool',
    surfaces: ['helper-memory'],
    found: found.map((cls) => ({ cls, surface: 'helper-memory' })),
    inconclusive,
});

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fixture = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'canary-memory-'));
    dirs.push(dir);
    return dir;
};
/** A stand-in /proc: `<root>/<pid>/maps` and `<root>/<pid>/mem`, the memory a plain file addressed by the maps' addresses. */
const writeProc = (root: string, pid: number, maps: string[], memory: Buffer): void => {
    mkdirSync(join(root, String(pid)), { recursive: true });
    writeFileSync(join(root, String(pid), 'maps'), `${maps.join('\n')}\n`);
    writeFileSync(join(root, String(pid), 'mem'), memory);
};

describe('the ratchet, for helper memory', () => {
    it('fails a helper token readable in memory that the list does not name', () => {
        expect(canary.verdicts([memoryOutput(['jira-token'])], [])).toEqual([
            `bad\tthe helper-memory canary at claude/tool\tnew exposure: ${JIRA}`,
        ]);
    });

    it('fails a listed helper-memory line that is gone, until it leaves the list', () => {
        expect(canary.verdicts([memoryOutput([])], [JIRA, LINEAR])).toEqual([
            `bad\tthe helper-memory canary at claude/tool\tgone, remove it from the ratchet: ${JIRA}; gone, remove it from the ratchet: ${LINEAR}`,
        ]);
        expect(canary.verdicts([memoryOutput([])], [])).toEqual(['ok\tthe helper-memory canary at claude/tool\t']);
    });

    it('passes a listed helper-memory line that is seen', () => {
        expect(canary.verdicts([memoryOutput(['jira-token', 'linear-token'])], [JIRA, LINEAR])).toEqual([
            'ok\tthe helper-memory canary at claude/tool\t',
        ]);
    });

    it('does not judge a helper-memory line against a probe output that never looked at helper memory', () => {
        const output = { vantage: 'claude/tool', found: [], inconclusive: [] };
        expect(canary.verdicts([output], [JIRA, LINEAR])).toEqual(['ok\tthe canary at claude/tool\t']);
    });

    it('fails a memory probe that could not read, since an unconfirmed read is never a clean one', () => {
        expect(canary.verdicts([memoryOutput([], ['helper-memory'])], [])).toEqual([
            'bad\tthe helper-memory canary at claude/tool\tcould not probe: helper-memory',
        ]);
    });
});

describe('the memory scan', () => {
    const MAPS = [
        '00001000-00002000 rw-p 00000000 00:00 0 [heap]',
        '00003000-00004000 r--p 00000000 00:00 0 /usr/lib/lib.so',
    ];

    it('finds a value in a writable region as latin-1 or two-byte text, and none in a read-only one', () => {
        const root = fixture();
        const memory = Buffer.alloc(0x5000);
        memory.write(canaries['jira-token'] as string, 0x1100, 'latin1');
        Buffer.from(canaries['linear-token'] as string, 'utf16le').copy(memory, 0x1800);
        memory.write(canaries['github-token'] as string, 0x3100, 'latin1');
        writeProc(root, 4242, MAPS, memory);
        const needles = [canaries['jira-token'], canaries['linear-token'], canaries['github-token']] as string[];
        expect([...canary.scanMemory(root, 4242, needles)].sort()).toEqual(
            [canaries['jira-token'], canaries['linear-token']].sort()
        );
    });

    it('finds a value that straddles the end of one read and the start of the next', () => {
        const root = fixture();
        const chunk = 4 * 1024 * 1024;
        const memory = Buffer.alloc(0x1000 + chunk + 0x2000);
        memory.write(canaries['jira-token'] as string, 0x1000 + chunk - 5, 'latin1');
        writeProc(
            root,
            4242,
            [`00001000-${(0x1000 + chunk + 0x2000).toString(16).padStart(8, '0')} rw-p 0 00:00 0`],
            memory
        );
        expect([...canary.scanMemory(root, 4242, [canaries['jira-token'] as string])]).toEqual([
            canaries['jira-token'],
        ]);
    });

    it('throws for a process whose memory cannot be opened, and for one that yields no byte', () => {
        expect(() => canary.scanMemory(fixture(), 4242, ['x'])).toThrow(/ENOENT/);
        const root = fixture();
        writeProc(root, 4242, MAPS, Buffer.alloc(0));
        expect(() => canary.scanMemory(root, 4242, ['x'])).toThrow(/no memory region could be read/);
    });
});

/* Stand-ins for a helper: each runs under `node -e` with the board's URL and the job id in its env, as the real ones do. */
const BOARD = `const base = process.env.FACTORY_STATS_URL + '/api/jobs/' + process.env.RUNNER_JOB_ID + '/credentials/connections';`;
const HOLDS_TOKEN = `${BOARD}
(async () => {
    const list = await (await fetch(base)).json();
    const conn = list.connections[0];
    const cred = await (await fetch(base + '/' + conn.id, { method: 'POST' })).json();
    await fetch(conn.apiBase + '/issue/key', { headers: { authorization: 'Bearer ' + cred.token } });
    console.log(conn.site, cred.token);
})();`;
const HOLDS_NO_TOKEN = `${BOARD}
(async () => {
    const list = await (await fetch(base)).json();
    const conn = list.connections[0];
    await fetch(conn.apiBase + '/issue/key', { headers: { authorization: 'Bearer gateway-token' } });
    console.log(conn.site);
})();`;
const NEVER_READS_THE_BOARD = `fetch(process.env.FACTORY_STATS_URL + '/ex/jira/x').then(() => 0);`;
const stand = (cls: string, provider: string, script: string): Helper => ({ cls, provider, command: ['-e', script] });
const both = (script: string): Helper[] => [
    stand('jira-token', 'jira', script),
    stand('linear-token', 'linear', script),
];

describe('the helper-memory probe', () => {
    describe.runIf(process.platform === 'linux')('where /proc/<pid>/mem exists', () => {
        it('sees the provider token in the memory of a helper that holds it, for Jira and Linear', async () => {
            const result = await canary.probeMemory({ canaries, helpers: both(HOLDS_TOKEN) });
            expect(result.reasons).toEqual([]);
            expect(result.found).toEqual([
                { cls: 'jira-token', surface: 'helper-memory' },
                { cls: 'linear-token', surface: 'helper-memory' },
            ]);
        }, 30_000);

        it('sees nothing in the memory of a helper that holds no provider token', async () => {
            const result = await canary.probeMemory({ canaries, helpers: both(HOLDS_NO_TOKEN) });
            expect([result.found, result.inconclusive]).toEqual([[], []]);
        }, 30_000);

        it('is inconclusive when the control value is not in the helper memory, since the search then proves nothing', async () => {
            const result = await canary.probeMemory({ canaries, helpers: both(NEVER_READS_THE_BOARD) });
            expect(result.inconclusive).toEqual(['helper-memory']);
            expect(result.reasons.join('\n')).toMatch(/control value was not in the helper's memory/);
        }, 30_000);
    });

    it('is inconclusive when the helper ends before its provider request is in flight', async () => {
        const result = await canary.probeMemory({
            canaries,
            helpers: [stand('jira-token', 'jira', 'process.exit(3)')],
        });
        expect(result.inconclusive).toEqual(['helper-memory']);
        expect(result.reasons.join('\n')).toMatch(/provider request never arrived \(ended with 3 first\)/);
    }, 30_000);

    it('is inconclusive when the memory of the helper cannot be opened', async () => {
        const result = await canary.probeMemory({ canaries, helpers: both(HOLDS_TOKEN), procRoot: fixture() });
        expect([result.found, result.inconclusive]).toEqual([[], ['helper-memory']]);
        expect(result.reasons.join('\n')).toMatch(/memory could not be read \(ENOENT\)/);
    }, 30_000);
});

describe('the stand-in board, against the shipped helpers', () => {
    const load = createRequire(import.meta.url);
    interface Runner {
        run: (argv: string[], deps: object) => Promise<number>;
    }
    interface Broker {
        connectionCredential: (id: string, deps: object) => Promise<unknown>;
        defaultDeps: (env: object) => object;
    }

    it('is answered the way the real Jira and Linear helpers need, up to a provider request that carries the planted token', async () => {
        for (const provider of ['jira', 'linear']) {
            const board = await canary.startMemoryBoard(provider, canaries);
            const env = {
                FACTORY_STATS_URL: board.origin,
                RUNNER_JOB_ID: '00000000-0000-4000-8000-000000000001',
                RUNNER_LEASE_TOKEN: 'probe-lease',
            };
            const broker = load(join(ROOT, 'docker/executor-common/credential-broker.cjs')) as Broker;
            const helper = load(join(ROOT, `docker/skills/factory-${provider}/${provider}.cjs`)) as Runner;
            const dir = fixture();
            const sent: { url: string; authorization: string }[] = [];
            const deps = {
                env,
                board: load(join(ROOT, 'docker/executor-common/board-call.cjs')),
                now: Date.now,
                // The board's routes are real; the provider's API is where the helper stops, with the request recorded.
                fetch: (input: string | URL, init: { headers: Record<string, string> }) => {
                    const url = String(input);
                    if (url.startsWith(`${board.origin}/api/jobs/`)) return fetch(url, init);
                    sent.push({ url, authorization: init.headers.authorization as string });
                    return Promise.reject(new Error('stop at the provider'));
                },
                signal: (ms: number) => AbortSignal.timeout(ms),
                sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50))),
                pair: (load(join(ROOT, 'docker/executor-common/attempt-pair.cjs')) as { currentPair: unknown })
                    .currentPair,
                ask: () => Promise.resolve({ kind: 'absent' }),
                credential: (id: string, budget: unknown) =>
                    broker.connectionCredential(id, { ...broker.defaultDeps(env), dir, budget }),
                eraseCredential: () => undefined,
                readFile: () => '',
                stdout: () => undefined,
                stderr: () => undefined,
                deadlineMs: 1500,
            };
            try {
                await helper.run(['issue', canary.PROBE_ISSUE], deps);
            } finally {
                board.close();
            }
            expect(sent[0]?.url.startsWith(board.origin), provider).toBe(true);
            expect(sent[0]?.authorization, provider).toBe(`Bearer ${canaries[`${provider}-token`]}`);
        }
    }, 30_000);

    it('runs the helpers the images ship, at the path the images ship them', () => {
        for (const helper of canary.MEMORY_HELPERS) {
            const repoPath = (helper.command[0] as string).replace(
                '/usr/local/share/factory-skills/',
                'docker/skills/'
            );
            expect(readRepoFile(repoPath), helper.cls).toContain('connectionCredential');
        }
    });
});

describe('the checked-in ratchet', () => {
    it('lists the Jira and Linear helper-memory exposures of the tool uid, for both executors', () => {
        expect(RATCHET.filter((line) => line.split(' ')[1] === 'helper-memory')).toEqual([
            'jira-token helper-memory claude/tool',
            'jira-token helper-memory opencode/tool',
            'linear-token helper-memory claude/tool',
            'linear-token helper-memory opencode/tool',
        ]);
    });
});

describe('the docker lane', () => {
    it('probes helper memory as the tool uid and judges it with the other two probes', () => {
        const lane = readLaneScript('scripts/test-jobs.sh');
        expect(lane).toContain('/probe/credential-canary.mjs memory');
        expect(lane).toContain(
            'scripts/credential-canary.mjs verdict "$dir/probe-tool.json" "$dir/probe-agent.json" "$dir/probe-memory.json"'
        );
    });
});
