import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT, readLaneScript, readRepoFile } from './fixtures/repo-files.js';

/*
 * The credential canary: the ratchet's semantics, the probe's surfaces and the tool env's telemetry header.
 * The driver container env builders are pinned in driver/test/base-branch-executors.test.ts (the reach budget). The docker lane (scripts/lanes/jobs/credential-canary.sh) runs the
 * same module inside the real runner images; what is pinned here has no docker in it.
 */
type Canaries = Record<string, string>;
interface Found {
    cls: string;
    surface: string;
}
interface Canary {
    RATCHET_FILE: string;
    SURFACES: string[];
    CLASSES: Record<string, { env: string | null; roles: string[] }>;
    plant: (runId: string, classes?: string[]) => Canaries;
    canaryValue: (canaries: Canaries, cls: string) => string;
    parseSurfaces: (text: string) => string[];
    parseRatchet: (text: string) => string[];
    judge: (run: {
        ratchet: string[];
        seen: string[];
        probed: { surfaces: string[]; vantages: string[]; classes?: string[] };
        inconclusive?: string[];
    }) => { added: string[]; vanished: string[]; inconclusive: string[] };
    exposure: (cls: string, surface: string, vantage: string) => string | null;
    probe: (options: {
        canaries: Canaries;
        roots?: string[];
        helpers?: string[];
        env?: Record<string, string>;
        surfaces?: string[];
    }) => {
        found: Found[];
        inconclusive: string[];
        surfaces: string[];
        classes: string[];
    };
    verdicts: (
        outputs: { vantage: string; found: Found[]; inconclusive: string[]; surfaces?: string[]; classes?: string[] }[],
        ratchet: string[]
    ) => string[];
}
const canary = (await import(pathToFileURL(join(ROOT, 'scripts/credential-canary.mjs')).href)) as Canary;
const RATCHET = canary.parseRatchet(readRepoFile(canary.RATCHET_FILE));
const ENV_ONLY = { surfaces: ['env'], vantages: ['claude/agent'] };
const LINE = 'anthropic-api-key env claude/agent';
const CLEAN_ENV = { PATH: process.env.PATH ?? '' };

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fixture = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'canary-'));
    dirs.push(dir);
    return dir;
};

describe('the ratchet', () => {
    it('fails an exposure the list does not name', () => {
        const run = canary.judge({ ratchet: [], seen: [LINE], probed: ENV_ONLY });
        expect(run.added).toEqual([LINE]);
    });

    it('fails a listed exposure that is gone, until it leaves the list', () => {
        const gone = canary.judge({ ratchet: [LINE], seen: [], probed: ENV_ONLY });
        expect(gone.vanished).toEqual([LINE]);
        const removed = canary.judge({ ratchet: [], seen: [], probed: ENV_ONLY });
        expect([removed.added, removed.vanished, removed.inconclusive]).toEqual([[], [], []]);
    });

    it('passes a listed exposure that is seen, and does not judge a line the run could not see', () => {
        const other = 'github-token helper-stdout claude/tool';
        const run = canary.judge({ ratchet: [LINE, other], seen: [LINE], probed: ENV_ONLY });
        expect([run.added, run.vanished]).toEqual([[], []]);
    });

    it('rejects a malformed line and keeps the checked-in list sorted, well formed and empty', () => {
        expect(() => canary.parseRatchet('anthropic-api-key claude/agent')).toThrow(/malformed ratchet line/);
        expect(RATCHET).toEqual([...RATCHET].sort());
        expect(RATCHET).toEqual([]);
    });

    it('fails a probe that could not run, since an unconfirmed read is never a clean one', () => {
        const output = { vantage: 'claude/tool', found: [], inconclusive: ['git-credential-fill'] };
        expect(canary.verdicts([output], [])).toEqual([
            'bad\tthe canary at claude/tool\tcould not probe: git-credential-fill',
        ]);
    });

    it('records the member secret and the agent telemetry header as held by design', () => {
        expect(canary.exposure('member-env-secret', 'env', 'claude/tool')).toBeNull();
        expect(canary.exposure('otlp-header', 'env', 'claude/agent')).toBeNull();
        expect(canary.exposure('otlp-header', 'env', 'claude/tool')).toBe('otlp-header env claude/tool');
    });
});

describe('the probe', () => {
    const canaries = canary.plant('unit');

    it('sees a canary in the env, in a readable file and in a helper stdout, each on its own surface', () => {
        const dir = fixture();
        writeFileSync(join(dir, 'config.json'), `{"key":"${canaries['secret-store-key']}"}`);
        const { found } = canary.probe({
            canaries,
            roots: [dir],
            helpers: [`echo ${canaries['github-token']}`],
            env: { ...CLEAN_ENV, ANTHROPIC_API_KEY: canaries['anthropic-api-key'] as string },
        });
        expect(found).toEqual(
            expect.arrayContaining([
                { cls: 'anthropic-api-key', surface: 'env' },
                { cls: 'secret-store-key', surface: 'file' },
                { cls: 'github-token', surface: 'helper-stdout' },
            ])
        );
    });

    it('sees nothing in a clean env and an empty tree', () => {
        expect(canary.probe({ canaries, roots: [fixture()], env: CLEAN_ENV }).found).toEqual([]);
    });

    it('reports a command that could not start as inconclusive, and one that ran and refused as clean', () => {
        const dir = fixture();
        const unstartable = canary.probe({ canaries, roots: [dir], env: { PATH: '' } });
        expect(unstartable.inconclusive).toContain('git-credential-fill');
        const failed = canary.probe({ canaries, roots: [dir], helpers: ['exit 3'], env: CLEAN_ENV });
        expect(failed.inconclusive).not.toContain('helper-stdout');
        expect(failed.found).toEqual([]);
        const missing = canary.probe({ canaries, roots: [dir], helpers: ['exit 127'], env: CLEAN_ENV });
        expect(missing.inconclusive).toContain('helper-stdout');
    });

    it('fails the verdict for a canary leaked into a file under the tool uid', () => {
        const dir = fixture();
        writeFileSync(join(dir, 'leak.txt'), canaries['artifact-store-credential'] as string);
        const { found } = canary.probe({ canaries, roots: [dir], env: CLEAN_ENV });
        const [line] = canary.verdicts([{ vantage: 'claude/tool', found, inconclusive: [] }], RATCHET);
        expect(line).toMatch(
            /^bad\tthe canary at claude\/tool\tnew exposure: artifact-store-credential file claude\/tool/
        );
    });
});

const BROKER = createRequire(import.meta.url)(join(ROOT, 'docker/executor-common/factory-tool.cjs')) as {
    toolEnv: (env: Record<string, string>, sharedTmp?: string, mode?: { reviewer?: boolean }) => Record<string, string>;
};

describe('the tool env', () => {
    it('keeps the OTLP header out of the tool env', () => {
        const tool = BROKER.toolEnv({
            OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer x',
            RUNNER_LEASE_TOKEN: 'lease',
        });
        expect(Object.keys(tool)).not.toContain('OTEL_EXPORTER_OTLP_HEADERS');
        expect(Object.keys(tool)).toContain('RUNNER_LEASE_TOKEN');
    });
});

describe('the docker lane', () => {
    it('is the credential-canary phase and judges through the module', () => {
        const lane = readLaneScript('scripts/test-jobs.sh');
        expect(lane).toContain('begin_phase credential-canary');
        expect(lane).toContain('scripts/credential-canary.mjs verdict');
        expect(lane).toContain('/probe/credential-canary.mjs probe');
    });
});

describe('a run that probes some surfaces and some classes', () => {
    const planted = ['anthropic-api-key', 'claude-oauth-token', 'secret-store-key'];
    const kind = canary.plant('kind', planted);
    const value = (cls: string): string => canary.canaryValue(kind, cls);
    const listed = [
        'anthropic-api-key env claude/agent',
        'github-token git-credential-fill claude/agent',
        'openrouter-api-key env claude/agent',
    ];
    const kindRun = {
        vantage: 'claude/agent',
        inconclusive: [],
        surfaces: ['env', 'proc-environ', 'file'],
        classes: planted,
    };
    const seen = [{ cls: 'anthropic-api-key', surface: 'env' }];

    it('plants only the classes it is given and reads one back', () => {
        expect(Object.keys(kind)).toEqual(planted);
        expect(value('secret-store-key')).toBe('CANARY-secret-store-key-kind');
    });

    it('refuses to plant or read a class it does not know', () => {
        expect(() => canary.plant('kind', ['no-such-class'])).toThrow(/unknown credential class: no-such-class/);
        expect(() => canary.canaryValue(kind, 'openai-api-key')).toThrow(/no canary for openai-api-key/);
    });

    it('reads a surface list, all of them when it is empty, and refuses an unknown one', () => {
        expect(canary.parseSurfaces('env,file')).toEqual(['env', 'file']);
        expect(canary.parseSurfaces('')).toEqual(canary.SURFACES.filter((surface) => surface !== 'helper-memory'));
        expect(() => canary.parseSurfaces('env,bogus')).toThrow(/unknown surface: bogus/);
    });

    it('reads only the surfaces it is told to, and says which', () => {
        const dir = fixture();
        writeFileSync(join(dir, 'leak.txt'), value('secret-store-key'));
        const run = canary.probe({
            canaries: kind,
            roots: [dir],
            helpers: [`echo ${value('anthropic-api-key')}`],
            env: { PATH: '', ANTHROPIC_API_KEY: value('anthropic-api-key') },
            surfaces: ['env', 'file'],
        });
        expect(run.found).toEqual(
            expect.arrayContaining([
                { cls: 'anthropic-api-key', surface: 'env' },
                { cls: 'secret-store-key', surface: 'file' },
            ])
        );
        expect(run.found.map((found) => found.surface)).not.toContain('helper-stdout');
        expect(run.inconclusive).toEqual([]);
        expect([run.surfaces, run.classes]).toEqual([['env', 'file'], planted]);
    });

    it('does not judge a listed line whose class the run did not plant', () => {
        const probed = { surfaces: ['env'], vantages: ['claude/agent'] };
        const some = canary.judge({
            ratchet: listed,
            seen: [listed[0] as string],
            probed: { ...probed, classes: planted },
        });
        expect([some.added, some.vanished]).toEqual([[], []]);
        const every = canary.judge({ ratchet: listed, seen: [listed[0] as string], probed });
        expect(every.vanished).toEqual(['openrouter-api-key env claude/agent']);
    });

    it('judges a kind-shaped probe: the planted line passes, a gone line and a leak fail', () => {
        expect(canary.verdicts([{ ...kindRun, found: seen }], listed)).toEqual(['ok\tthe canary at claude/agent\t']);
        expect(canary.verdicts([{ ...kindRun, found: [] }], listed)).toEqual([
            'bad\tthe canary at claude/agent\tgone, remove it from the ratchet: anthropic-api-key env claude/agent',
        ]);
        const leak = [...seen, { cls: 'secret-store-key', surface: 'file' }];
        expect(canary.verdicts([{ ...kindRun, found: leak }], listed)).toEqual([
            'bad\tthe canary at claude/agent\tnew exposure: secret-store-key file claude/agent',
        ]);
    });
});

describe('the ratchet after git moved to the gateway', () => {
    it('lists no git-credential-fill exposure', () => {
        const lines = readRepoFile('scripts/credential-canary.ratchet')
            .split('\n')
            .filter((line) => line.trim() !== '' && !line.startsWith('#'));
        expect(lines.filter((line) => line.split(' ')[1] === 'git-credential-fill')).toEqual([]);
    });

    it('lists no GitHub helper exposure and probes with gh', () => {
        expect(readRepoFile('scripts/credential-canary.ratchet')).not.toContain('github-token helper-stdout');
        const lane = readRepoFile('scripts/lanes/jobs/credential-canary.sh');
        expect(lane).toContain("CANARY_HELPER='gh auth token'");
        expect(lane).not.toContain('github-credential');
    });
});

describe('the ratchet after the Claude Code reviewer moved to the gateway', () => {
    it('lists no model credential line for the Claude Code reviewer', () => {
        const lines = readFileSync(new URL('../../scripts/credential-canary.ratchet', import.meta.url), 'utf8').split(
            '\n'
        );
        const model =
            /^(claude-oauth-token|anthropic-auth-token|anthropic-api-key|openrouter-api-key) \S+ claude\/reviewer$/;
        expect(lines.filter((line) => model.test(line))).toEqual([]);
    });
});

describe('the ratchet after the OpenCode reviewer moved to the gateway', () => {
    it('lists no model credential line for the OpenCode reviewer', () => {
        const lines = readRepoFile('scripts/credential-canary.ratchet').split('\n');
        const model =
            /^(anthropic-api-key|anthropic-auth-token|claude-oauth-token|openai-api-key|openai-compatible-api-key|openrouter-api-key|opencode-provider-key) \S+ opencode\/reviewer$/;
        expect(lines.filter((line) => model.test(line))).toEqual([]);
    });
});

describe('the empty ratchet', () => {
    const { ratchetVerdict } = canary as unknown as { ratchetVerdict: (ratchet: string[]) => string };

    it('judges a ratchet that still lists a line as not empty, and an empty one as ok', () => {
        expect(ratchetVerdict([])).toBe('ok\tthe canary ratchet is empty\t');
        const listed = ratchetVerdict(['github-token helper-stdout claude/tool']);
        expect(listed.startsWith('bad\tthe canary ratchet is empty\t')).toBe(true);
        expect(listed).toContain('github-token helper-stdout claude/tool');
    });

    it('fails any exposure against the empty checked-in ratchet', () => {
        const found = [{ cls: 'github-token', surface: 'helper-stdout' }];
        const [line] = canary.verdicts([{ vantage: 'claude/tool', found, inconclusive: [] }], RATCHET);
        expect(line).toBe('bad\tthe canary at claude/tool\tnew exposure: github-token helper-stdout claude/tool');
    });

    it('asserts the empty ratchet in the docker lane and in the kind lane', () => {
        for (const lane of ['scripts/test-jobs.sh', 'scripts/test-k8s.sh']) {
            const text = readLaneScript(lane);
            const phase = text.slice(text.indexOf('if selected_phase credential-canary; then'));
            expect(phase, lane).toContain('scripts/credential-canary.mjs ratchet');
            expect(phase, lane).toContain('the canary ratchet is empty');
        }
    });
});

describe('the ratchet at the end of the model credential slices', () => {
    it('lists no model credential in the ratchet', () => {
        const lines = canary.parseRatchet(readRepoFile('scripts/credential-canary.ratchet'));
        const model = [
            'claude-oauth-token',
            'anthropic-auth-token',
            'anthropic-api-key',
            'openrouter-api-key',
            'openai-api-key',
            'openai-compatible-api-key',
            'opencode-provider-key',
        ];
        expect(lines.filter((line) => model.includes(line.split(' ')[0] as string))).toEqual([]);
    });
});
