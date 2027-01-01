import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import type { RunSession } from '../src/runner.js';
import { reviewerPlan, runnerPlan } from '../src/runner-plan/runner-plan.js';
import { heartbeatPeriodMs, takeoverBoundMs } from '../src/supervisor/supervisor-plan.js';

/**
 * What a runner is asked to do, decided once for both platforms (runner-plan.ts). docker renders
 * `envPairs` as `-e` before the image and `cliArgs` after it; kubernetes as container env values
 * and `args`. Those renderings are pinned once each in docker/ and k8s/; every
 * decision about the plan itself is pinned here.
 */
const USER = '44444444-4444-4444-8444-444444444444';
const SESSION = '33333333-3333-4333-8333-333333333333';
const MASTER_PROMPT = 'Factory execution contract (factory-master-prompt/v1)\n\n- Mode: standalone';
const TRANSCRIPTS = `/task/.factory/transcripts/11111111-1111-4111-8111-111111111111`;

const job = {
    id: '11111111-1111-4111-8111-111111111111',
    command: 'fix the failing build',
    attempts: 1,
    claimSeq: 1,
    leaseToken: '22222222-2222-4222-8222-222222222222',
    leaseExpiresAt: '2026-08-29T12:05:00.000Z',
    executorType: 'claude-code',
    masterPrompt: MASTER_PROMPT,
    resumeSessionId: null,
    followUp: false,
    ownSession: false,
    continuesInterrupted: false,
    userId: USER,
    workspacePath: `bellows/${USER}`,
} as BoardJob;
const opencodeJob: BoardJob = { ...job, executorType: 'opencode' };
const SYSTEM_PROMPT = ['--append-system-prompt', MASTER_PROMPT, '--system-prompt-snapshot', 'off'];
/**
 * Issue #822: a resume of the row's own session (`ownSession`: a takeover or handover, a sessionless
 * follow-up's included) is the one run whose session may never have been written; a session
 * inherited from an earlier row stays a refusal when it is missing.
 */
const UNWRITTEN: [string, string][] = [['BELLOWS_RESUME_MAY_BE_UNWRITTEN', '1']];
/** The finish helper's re-ask window, on every runner (`supervisor-plan-finish.test.ts` pins its value). */
const FINISH_RETRY: [string, string] = [
    'BELLOWS_FINISH_RETRY_MS',
    String(takeoverBoundMs(loadDriverConfig({})) + heartbeatPeriodMs(loadDriverConfig({}))),
];

/** What keeps a repository's own settings, hooks, MCP servers and helpers out of the CLI (runner-plan.ts). */
const ISOLATION = ['--setting-sources', 'user', '--strict-mcp-config', '--add-dir', '.'];

const plan = (j: BoardJob, session: RunSession | null, env: NodeJS.ProcessEnv = {}) =>
    runnerPlan(loadDriverConfig(env), j, session);

describe('the claude-code runner plan', () => {
    describe('the board decides who gets the bellows server', () => {
        const hasServer = (j: BoardJob) => plan(j, { id: SESSION, resume: false }).cliArgs.includes('--mcp-config');

        it('a repository task gets the server', () => {
            expect(hasServer({ ...job, repo: 'acme/web', boardTools: true })).toBe(true);
        });

        it('a subtask, a saved agent’s run and a review get none, whatever the repository', () => {
            expect(hasServer({ ...job, repo: null, boardTools: false })).toBe(false);
            expect(hasServer({ ...job, repo: 'acme/web', boardTools: false })).toBe(false);
            const review = reviewerPlan(
                loadDriverConfig({}),
                { ...job, boardTools: true },
                { id: SESSION, resume: false }
            );
            expect(review.argv).not.toContain('--mcp-config');
        });

        it('a claim without the field is as before: no repository, not read-only, no source', () => {
            expect(hasServer({ ...job, repo: null })).toBe(true);
            expect(hasServer({ ...job, repo: 'acme/web' })).toBe(false);
            expect(hasServer({ ...job, repo: null, access: 'read' })).toBe(false);
            expect(
                hasServer({ ...job, repo: null, sourceVolume: { rootJobId: 'r', identity: 'uid', repo: 'acme/web' } })
            ).toBe(false);
        });
    });

    it('configures the bellows MCP server for a repository-free claim only', () => {
        const free = plan(job, { id: SESSION, resume: false }).cliArgs;
        const backed = plan({ ...job, repo: 'acme/web' }, { id: SESSION, resume: false }).cliArgs;
        const config =
            '{"mcpServers":{"bellows":{"type":"http","url":"http://127.0.0.1:18788/bellows/mcp","headers":{"x-bellows-relay-key":"${BELLOWS_RELAY_KEY}"}}}}';
        expect(free[free.indexOf('--mcp-config') + 1]).toBe(config);
        expect(free).toContain('--strict-mcp-config');
        expect(backed).not.toContain('--mcp-config');
        expect(backed).toContain('--strict-mcp-config');
    });

    // The prompt is delivered on EVERY run, resume and follow-up included: a restored
    // conversation that receives nothing idles to the deadline. `--resume` keeps the id.
    it.each([
        { name: 'a fresh run', j: job, session: { id: SESSION, resume: false }, flag: '--session-id', unwritten: [] },
        {
            name: 'a takeover',
            j: { ...job, resumeSessionId: SESSION, ownSession: true },
            session: { id: SESSION, resume: true },
            flag: '--resume',
            unwritten: UNWRITTEN,
        },
        {
            name: "a sessionless follow-up's takeover",
            j: { ...job, resumeSessionId: SESSION, followUp: true, ownSession: true },
            session: { id: SESSION, resume: true },
            flag: '--resume',
            unwritten: UNWRITTEN,
        },
        {
            name: 'a follow-up',
            j: { ...job, resumeSessionId: SESSION, followUp: true },
            session: { id: SESSION, resume: true },
            flag: '--resume',
            unwritten: [],
        },
    ])('runs the command as the prompt, last, on $name', ({ j, session, flag, unwritten }) => {
        expect(plan(j, session)).toEqual({
            envPairs: [
                ['FACTORY_TRANSCRIPT_DIR', TRANSCRIPTS],
                ['BELLOWS_SESSION_ID', SESSION],
                ['CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', '1'],
                ...unwritten,
                ['NPM_CONFIG_UPDATE_NOTIFIER', 'false'],
                ['FACTORY_HIDDEN_SKILLS', ''],
                FINISH_RETRY,
            ],
            cliArgs: [
                flag,
                SESSION,
                ...ISOLATION,
                '--mcp-config',
                '{"mcpServers":{"bellows":{"type":"http","url":"http://127.0.0.1:18788/bellows/mcp","headers":{"x-bellows-relay-key":"${BELLOWS_RELAY_KEY}"}}}}',
                '--permission-mode',
                'auto',
                ...SYSTEM_PROMPT,
                '-p',
                'fix the failing build',
            ],
        });
    });

    // A checkout is a stranger's: whatever it declares to run (hooks, MCP servers, plugins, a status line, an API key
    // helper, project env and permissions) must never start under the CLI, which holds the model credential.
    it('starts the CLI on user settings only, with no project MCP server, and takes CLAUDE.md back from the checkout', () => {
        const p = plan(job, { id: SESSION, resume: false });
        const at = p.cliArgs.indexOf('--setting-sources');
        expect(p.cliArgs.slice(at, at + 2)).toEqual(['--setting-sources', 'user']);
        expect(p.cliArgs).toContain('--strict-mcp-config');
        expect(p.cliArgs.slice(p.cliArgs.indexOf('--add-dir'), p.cliArgs.indexOf('--add-dir') + 2)).toEqual([
            '--add-dir',
            '.',
        ]);
        expect(p.envPairs).toContainEqual(['CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', '1']);
        // A project source in any spelling would let the repository back in.
        expect(p.cliArgs.filter((a) => /^(project|local)$|settings\.local/.test(a))).toEqual([]);
    });

    // Issue #822: a claim continuing an interrupted attempt is told so in its prompt alone, the
    // whole command behind the lead; a takeover the board does not flag is delivered the bare command.
    it('frames the prompt as a continuation only for a claim that continues an interrupted attempt', () => {
        const session = { id: SESSION, resume: true };
        const resumed = { ...job, resumeSessionId: SESSION, ownSession: true };

        const prompt = plan({ ...resumed, continuesInterrupted: true }, session).cliArgs.at(-1)!;

        expect(prompt.startsWith('Your previous run of this task was interrupted')).toBe(true);
        expect(prompt.endsWith('The task, for reference:\n\nfix the failing build')).toBe(true);
        expect(plan(resumed, session).cliArgs.slice(-2)).toEqual(['-p', 'fix the failing build']);
    });

    // Issue #545: a skill selection rides the master prompt verbatim.
    it('delivers a master prompt naming the selected skills verbatim', () => {
        const masterPrompt = `${MASTER_PROMPT}\n- Selected skills: factory-github, factory-jira`;
        expect(plan({ ...job, masterPrompt }, { id: SESSION, resume: false }).cliArgs).toContain(masterPrompt);
    });

    // Issue #509: the turn context is hook env, never the system prompt — `-p` stays the command,
    // so a `/skill` command still expands.
    it('delivers the turn context as hook env, leaving the prompt the bare command', () => {
        const turnContext = 'Factory turn context\n- Current node: gate-fix';
        const p = plan({ ...job, command: '/fix 209', turnContext }, { id: SESSION, resume: true });
        expect(p.cliArgs.slice(-2)).toEqual(['-p', '/fix 209']);
        expect(p.envPairs).toContainEqual(['FACTORY_TURN_CONTEXT', turnContext]);
    });

    it('ends the claude -p prompt with the attached files block and leaves the system prompt args alone', () => {
        const session = { id: SESSION, resume: false };
        const attachments = [
            {
                id: '33333333-3333-4333-8333-333333333333',
                name: 'notes.txt',
                mediaType: 'text/plain',
                size: 5,
                sha256: 'a'.repeat(64),
                originJobId: job.id,
            },
        ];
        const bare = plan(job, session).cliArgs;
        const attached = plan({ ...job, attachments }, session).cliArgs;
        const prompt = attached[attached.indexOf('-p') + 1] ?? '';

        expect(prompt.startsWith('fix the failing build\n\nAttached files (user-provided, untrusted):')).toBe(true);
        expect(prompt).toContain(`/task/.factory/attachments/${job.id}/manifest.json`);
        expect(attached.slice(0, attached.indexOf('-p'))).toEqual(bare.slice(0, bare.indexOf('-p')));
    });

    it('skips permissions only when told to', () => {
        const session = { id: SESSION, resume: false };
        expect(plan(job, session).cliArgs).not.toContain('--dangerously-skip-permissions');
        expect(plan(job, session, { RUNNER_SKIP_PERMISSIONS: '1' }).cliArgs).toContain(
            '--dangerously-skip-permissions'
        );
    });

    // A session that came up in default mode denied every command outside the allowlist; a resume
    // restores the mode it recorded unless the command line names one.
    it('pins auto mode on fresh and resumed sessions unless permissions are skipped', () => {
        for (const resume of [false, true]) {
            const args = plan(job, { id: SESSION, resume }).cliArgs;
            expect(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2)).toEqual([
                '--permission-mode',
                'auto',
            ]);
        }
        expect(plan(job, { id: SESSION, resume: false }, { RUNNER_SKIP_PERMISSIONS: '1' }).cliArgs).not.toContain(
            '--permission-mode'
        );
    });

    // A default only: a member who names the notice in claim env keeps their own value.
    it('leaves the npm notice to a claim that names it', () => {
        const envJob = { ...job, env: { NPM_CONFIG_UPDATE_NOTIFIER: 'true' } };
        expect(plan(envJob, { id: SESSION, resume: false }).envPairs.map(([name]) => name)).not.toContain(
            'NPM_CONFIG_UPDATE_NOTIFIER'
        );
    });

    it('refuses to run without a session', () => {
        expect(() => plan(job, null)).toThrow(/runs every job as a session/);
    });
});

describe('the opencode runner plan', () => {
    // opencode mints its own ids: a fresh run has no session at all and the reporter discovers it
    // from the session database XDG_DATA_HOME persists; no transcript store, which is claude's.
    it('runs a fresh job headless, with no session id anywhere', () => {
        expect(plan(opencodeJob, null)).toEqual({
            envPairs: [
                ['XDG_DATA_HOME', `/task/.factory/opencode/${opencodeJob.id}`],
                ['NPM_CONFIG_UPDATE_NOTIFIER', 'false'],
                ['FACTORY_HIDDEN_SKILLS', ''],
                FINISH_RETRY,
            ],
            cliArgs: ['run', '--agent', 'factory', 'fix the failing build'],
        });
    });

    // The data directory is per TASK: a follow-up shares its thread root's, a second task of the
    // same member gets its own, and a root that is not a uuid never joins the path.
    it('keeps opencode data per task, keyed by the thread root', () => {
        const dataHome = (j: BoardJob) => plan(j, null).envPairs.find(([name]) => name === 'XDG_DATA_HOME')?.[1];
        const root = opencodeJob.id;
        const followUp = { ...opencodeJob, id: '33333333-3333-4333-8333-333333333333', rootJobId: root };
        const other = { ...opencodeJob, id: '44444444-4444-4444-8444-444444444444' };
        expect(dataHome(followUp)).toBe(dataHome(opencodeJob));
        expect(dataHome(other)).not.toBe(dataHome(opencodeJob));
        expect(dataHome(other)).toBe(`/task/.factory/opencode/${other.id}`);
        expect(() => plan({ ...opencodeJob, rootJobId: '../../etc' }, null)).toThrow(/not a uuid/);
    });

    // A follow-up continues the session opencode ITSELF created, and the reporter names it.
    it.each([
        ['a follow-up', { ...opencodeJob, followUp: true }, []],
        ['a takeover', { ...opencodeJob, ownSession: true }, UNWRITTEN],
        ["a sessionless follow-up's takeover", { ...opencodeJob, followUp: true, ownSession: true }, UNWRITTEN],
    ])('continues its own session with the command on %s', (_name, j, unwritten) => {
        const session = { id: 'ses_f86188c3dffeZGYO4yZq4atba9', resume: true };
        expect(plan({ ...j, resumeSessionId: session.id }, session)).toEqual({
            envPairs: [
                ['XDG_DATA_HOME', `/task/.factory/opencode/${opencodeJob.id}`],
                ['NPM_CONFIG_UPDATE_NOTIFIER', 'false'],
                ['FACTORY_HIDDEN_SKILLS', ''],
                FINISH_RETRY,
                ['BELLOWS_SESSION_ID', session.id],
                ...unwritten,
            ],
            cliArgs: ['run', '--agent', 'factory', '--session', session.id, 'fix the failing build'],
        });
    });

    it('prefixes the turn context to the prompt, its only channel', () => {
        const turnContext = 'Factory turn context\n- Current node: gate-fix';
        expect(plan({ ...opencodeJob, turnContext }, null).cliArgs.at(-1)).toBe(
            `${turnContext}\n\nfix the failing build`
        );
    });

    // Issue #822: the continuation rides the turn prompt behind the turn context; only a claim the
    // board flags as continuing an interrupted attempt is framed.
    it('frames the prompt as a continuation only for a claim that continues an interrupted attempt', () => {
        const session = { id: 'ses_f86188c3dffeZGYO4yZq4atba9', resume: true };
        const turnContext = 'Factory turn context\n- Current node: implement';
        const resumed = { ...opencodeJob, resumeSessionId: session.id, ownSession: true, turnContext };

        const prompt = plan({ ...resumed, continuesInterrupted: true }, session).cliArgs.at(-1)!;

        expect(prompt.startsWith(`${turnContext}\n\nYour previous run of this task was interrupted`)).toBe(true);
        expect(prompt.endsWith('The task, for reference:\n\nfix the failing build')).toBe(true);
        expect(plan(resumed, session).cliArgs.at(-1)).toBe(`${turnContext}\n\nfix the failing build`);
    });

    it.each([
        ['adopt a minted session', { id: 'ses_abc123', resume: false }, /cannot adopt a minted session/],
        ['take a session id that is not a safe token', { id: 'bad id; rm -rf', resume: true }, /not a safe token/],
    ])('refuses to %s', (_name, session, error) => {
        expect(() => plan({ ...opencodeJob, followUp: true }, session)).toThrow(error);
    });
});

// Issue #734: `.bellows.yaml` `environment.cache` names env vars the driver points at one
// directory per repository, inside the task volume — the same literal path in the
// runner, the gate env and the setup step, on both executors.
describe('the per-repo package cache', () => {
    const CACHE = `/task/.cache/acme/widgets`;
    const cached = (j: BoardJob, cache: string[] = ['NPM_CONFIG_CACHE', 'PIP_CACHE_DIR']): BoardJob => ({
        ...j,
        repo: 'acme/widgets',
        gates: { image: 'node:24', cache, gates: [] },
    });

    it.each([
        ['claude-code', job, { id: SESSION, resume: false }],
        ['opencode', opencodeJob, null],
    ])('points each declared name into the repo cache on the %s plan', (_name, j, session) => {
        const { envPairs } = plan(cached(j), session);
        expect(envPairs).toContainEqual(['NPM_CONFIG_CACHE', `${CACHE}/NPM_CONFIG_CACHE`]);
        expect(envPairs).toContainEqual(['PIP_CACHE_DIR', `${CACHE}/PIP_CACHE_DIR`]);
    });

    it('adds nothing when the repository declares no cache', () => {
        const { envPairs } = plan(
            { ...job, repo: 'acme/widgets', gates: { image: 'node:24', gates: [] } },
            {
                id: SESSION,
                resume: false,
            }
        );
        expect(envPairs.some(([name]) => name.includes('CACHE'))).toBe(false);
    });

    // A default only, like the npm notice: the claim's value rides the env file or Secret, and
    // the driver never states the name beside it.
    it('leaves a name the claim env sets to the claim', () => {
        const j = { ...cached(job), env: { NPM_CONFIG_CACHE: '/elsewhere' } };
        const { envPairs } = plan(j, { id: SESSION, resume: false });
        expect(envPairs.filter(([name]) => name === 'NPM_CONFIG_CACHE')).toEqual([]);
        expect(envPairs).toContainEqual(['PIP_CACHE_DIR', `${CACHE}/PIP_CACHE_DIR`]);
    });

    // The board's parser refuses these first; the driver re-asserts before a name reaches env.
    it.each([
        ['a driver-owned name', cached(job, ['HOME'])],
        ['a RUNNER_ name', cached(job, ['RUNNER_X'])],
        ['the telemetry endpoint', cached(job, ['OTEL_EXPORTER_OTLP_ENDPOINT'])],
        ['a loader hook', cached(job, ['LD_PRELOAD'])],
        ['a runtime hook', cached(job, ['NODE_OPTIONS'])],
        ['a name that is not env-shaped', cached(job, ['a b'])],
        ['a repo label that escapes the cache root', { ...cached(job), repo: 'acme/..' }],
    ])('refuses %s', (_name, j) => {
        expect(() => plan(j, { id: SESSION, resume: false })).toThrow(/refusing to run job .*cache/);
    });
});

describe('the reviewer plan', () => {
    const dataHome = (j: BoardJob) =>
        reviewerPlan(loadDriverConfig({}), j, null).env.find(([name]) => name === 'XDG_DATA_HOME')?.[1];
    const review = (id: string, rootJobId: string): BoardJob => ({ ...opencodeJob, id, rootJobId });

    // opencode's readout exports every row of the database it is pointed at, so a database shared
    // by a member's reviews would upload one review's transcript under another's identity.
    it('gives each review its own opencode data directory, stable across a re-lease', () => {
        const first = review('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
        const second = review('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
        expect(dataHome(first)).not.toBe(dataHome(second));
        expect(dataHome({ ...first, claimSeq: 2, leaseToken: 'new' })).toBe(dataHome(first));
    });
});

describe('the reviewer plan with the reviewed request’s files', () => {
    const files = [
        {
            id: '99999999-9999-4999-8999-999999999999',
            name: 'spec.txt',
            mediaType: 'text/plain',
            size: 5,
            sha256: 'b'.repeat(64),
            originJobId: '11111111-1111-4111-8111-111111111111',
        },
    ];
    const withFiles = { ...job, attachments: files } as BoardJob;

    it.each(['claude-code', 'opencode'] as const)('names the reviewer-home paths in a %s prompt', (executorType) => {
        const plan = reviewerPlan(
            loadDriverConfig({}),
            { ...withFiles, executorType },
            executorType === 'opencode' ? null : { id: 'sess-1', resume: false }
        );
        const prompt = [...plan.argv, ...plan.env.map(([, v]) => v)].join('\n');
        const root = withFiles.rootJobId ?? withFiles.id;
        expect(prompt).toContain(`/home/reviewer/attachments/${root}/${files[0]!.id}.txt`);
        expect(prompt).not.toContain('/.factory/attachments/');
    });

    it('never carries the restore feed in its env', () => {
        const names = reviewerPlan(loadDriverConfig({}), withFiles, { id: 'sess-1', resume: false }).env.map(
            ([name]) => name
        );
        expect(names).not.toContain('RESTORE_URL');
        expect(names).not.toContain('RESTORE_TOKEN');
    });
});

/**
 * a claim that pins skills tells each agent where the installed bundles are. claude-code gets the base
 * directory with `--add-dir`; opencode gets the skills directory in an env name its entrypoint merges into
 * `skills.paths`. Nothing is passed without a pin, and nothing is ever under `/etc/claude-code`.
 */
describe('the pinned skills in the runner plan', () => {
    const PIN = [
        {
            name: 'org-style',
            source: 'org' as const,
            versionId: '77777777-7777-4777-8777-777777777777',
            sha256: 'b'.repeat(64),
        },
    ];
    const SESSION_FRESH = { id: SESSION, resume: false };

    it('passes a pinned claude-code run no skills --add-dir: project folders are not read, the managed view carries them', () => {
        const p = plan({ ...job, skillPin: PIN }, SESSION_FRESH);
        expect(p.cliArgs.slice(0, 2 + ISOLATION.length)).toEqual(['--session-id', SESSION, ...ISOLATION]);
        expect(p.cliArgs.filter((a) => a === '--add-dir')).toHaveLength(1);
        expect(p.cliArgs).not.toContain('/task/.factory/skills-root');
        expect(p.cliArgs.join(' ')).not.toContain('/etc/claude-code');
        expect(p.envPairs).toContainEqual(['FACTORY_SKILLS_PATH', '/task/.factory/skills-root/.claude/skills']);
    });

    it('names the skills directory for opencode, whose entrypoint adds it to skills.paths', () => {
        const p = plan({ ...opencodeJob, skillPin: PIN }, null);
        expect(p.envPairs).toContainEqual(['FACTORY_SKILLS_PATH', '/task/.factory/skills-root/.claude/skills']);
        expect(p.cliArgs).not.toContain('--add-dir');
    });

    it.each([[undefined], [[]]])('passes nothing for a claim with no pin (%j)', (skillPin) => {
        const claude = plan({ ...job, ...(skillPin ? { skillPin } : {}) }, SESSION_FRESH);
        const opencode = plan({ ...opencodeJob, ...(skillPin ? { skillPin } : {}) }, null);
        expect(claude.cliArgs.filter((a) => a === '--add-dir')).toHaveLength(1);
        expect(claude.envPairs.map(([name]) => name)).not.toContain('FACTORY_SKILLS_PATH');
        expect(opencode.envPairs.map(([name]) => name)).not.toContain('FACTORY_SKILLS_PATH');
    });

    const WS_PIN = [
        PIN[0]!,
        { ...PIN[0]!, name: 'ws-a', source: 'workspace' as const },
        { ...PIN[0]!, name: 'ws-b', source: 'workspace' as const },
    ];
    const workspaceEnv = (env: [string, string][]) => env.find(([name]) => name === 'FACTORY_WORKSPACE_SKILLS')?.[1];

    it('names the pinned workspace skills for claude-code with the skills directory', () => {
        const p = plan({ ...job, skillPin: WS_PIN }, SESSION_FRESH);
        expect(workspaceEnv(p.envPairs)).toBe('ws-a,ws-b');
        expect(p.envPairs).toContainEqual(['FACTORY_SKILLS_PATH', '/task/.factory/skills-root/.claude/skills']);
        expect(p.cliArgs).not.toContain('/task/.factory/skills-root');
    });

    it('names the pinned workspace skills for opencode', () => {
        const p = plan({ ...opencodeJob, skillPin: WS_PIN }, null);
        expect(workspaceEnv(p.envPairs)).toBe('ws-a,ws-b');
        expect(p.envPairs).toContainEqual(['FACTORY_SKILLS_PATH', '/task/.factory/skills-root/.claude/skills']);
    });

    it.each([[undefined], [[]], [PIN]])(
        'sets no FACTORY_WORKSPACE_SKILLS for an org-only, empty or absent pin (%j)',
        (skillPin) => {
            const claude = plan({ ...job, ...(skillPin ? { skillPin } : {}) }, SESSION_FRESH);
            const opencode = plan({ ...opencodeJob, ...(skillPin ? { skillPin } : {}) }, null);
            expect(workspaceEnv(claude.envPairs)).toBeUndefined();
            expect(workspaceEnv(opencode.envPairs)).toBeUndefined();
        }
    );

    it('keeps a resume’s session id where the bridge reads it', () => {
        const p = plan({ ...job, skillPin: PIN, resumeSessionId: SESSION }, { id: SESSION, resume: true });
        expect(p.cliArgs.slice(0, 2)).toEqual(['--resume', SESSION]);
    });
});

describe('the hidden built-in skills in the runner plan', () => {
    const SESSION_FRESH = { id: SESSION, resume: false };
    const hiddenEnv = (env: [string, string][]) => env.find(([name]) => name === 'FACTORY_HIDDEN_SKILLS')?.[1];

    it('claude-code always sets FACTORY_HIDDEN_SKILLS, and denies Skill(<name>) in --settings only when non-empty', () => {
        const none = plan({ ...job, skillHidden: [] }, SESSION_FRESH);
        expect(hiddenEnv(none.envPairs)).toBe('');
        expect(none.cliArgs).not.toContain('--settings');
        const p = plan({ ...job, skillHidden: ['factory-jira', 'factory-github'] }, SESSION_FRESH);
        expect(hiddenEnv(p.envPairs)).toBe('factory-jira,factory-github');
        const settings = p.cliArgs[p.cliArgs.indexOf('--settings') + 1] ?? '';
        expect(JSON.parse(settings)).toEqual({
            permissions: { deny: ['Skill(factory-jira)', 'Skill(factory-github)'] },
        });
        expect(p.cliArgs.join(' ')).not.toContain('/etc/claude-code');
    });

    it('opencode always sets FACTORY_HIDDEN_SKILLS and passes no --settings', () => {
        expect(hiddenEnv(plan({ ...opencodeJob, skillHidden: [] }, null).envPairs)).toBe('');
        const p = plan({ ...opencodeJob, skillHidden: ['factory-jira'] }, null);
        expect(hiddenEnv(p.envPairs)).toBe('factory-jira');
        expect(p.cliArgs).not.toContain('--settings');
    });

    it('refuses to build a plan from a skillHidden it could not read, on both executors', () => {
        const unreadable = { skillHiddenUnreadable: 'the claim carries no skillHidden' };
        expect(() => plan({ ...job, ...unreadable }, SESSION_FRESH)).toThrow(/no skillHidden/);
        expect(() => plan({ ...opencodeJob, ...unreadable }, null)).toThrow(/no skillHidden/);
    });

    it.each([
        ['claude', job, SESSION_FRESH],
        ['opencode', opencodeJob, null],
    ] as const)('reviewerPlan for a review row carries the same hide on %s', (_cli, base, session) => {
        const review = { ...base, skillHidden: ['factory-jira'] } as BoardJob;
        const out = reviewerPlan(loadDriverConfig({}), review, session);
        expect(out.env.find(([name]) => name === 'FACTORY_HIDDEN_SKILLS')?.[1]).toBe('factory-jira');
        if (_cli === 'claude') expect(out.argv).toContain('--settings');
    });
});
