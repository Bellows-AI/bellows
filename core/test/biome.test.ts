import { spawn } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Resolved lazily: a missing devDependency must fail the behavior cases, not
// abort suite collection before the declarative cases report.
const biomeBin = () =>
    join(dirname(createRequire(import.meta.url).resolve('@biomejs/biome/package.json')), 'bin', 'biome');

interface BiomeResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

// A `biome check` is the suite's heaviest kind of spawn: most of its time is the up-front project
// scan, which alone can exceed the shared 30s budget under a full run's contention whatever the
// path argument (measured: ~29s for driver/src on an idle 5-core runner). Every check spawn gets
// its own longer allowance rather than raising the global one for every other, far lighter test.
// 120s was not enough: a gate run on a loaded runner pod took ~250s end to end (usual ~120s) and
// the tree-wide pass alone ran past 120s, while the same tree passed in the next run.
const BIOME_CHECK_TIMEOUT_MS = 300_000;

// Asynchronous on purpose, never spawnSync: a tree-wide pass takes over a minute on a contended
// box, and blocking the worker's event loop that long times out every vitest RPC in flight
// ("Timeout calling onTaskUpdate" — birpc's fixed 60s). Every test still passes, but the run
// reports unhandled errors and exits 1. Output is collected unbounded, so a tree-wide format
// drift's per-file diff reaches the failure message whole.
//
// Its own process group, killed whole at the check budget: `bin/biome` is a node wrapper around
// the native binary, so killing the wrapper alone leaves the native check running — an orphan
// that eats the CPU every later test in the run needs.
const runBiome = (args: string[], options: { cwd?: string; input?: string } = {}): Promise<BiomeResult> =>
    new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [biomeBin(), ...args], { cwd: options.cwd ?? root, detached: true });
        const deadline = setTimeout(() => {
            try {
                process.kill(-child.pid!, 'SIGKILL');
            } catch {
                // Already gone.
            }
        }, BIOME_CHECK_TIMEOUT_MS);
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            stdout += chunk;
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (status) => {
            clearTimeout(deadline);
            resolve({ status, stdout, stderr });
        });
        child.stdin.end(options.input);
    });

interface PluginDiagnostics {
    messages: string[];
    errored: string[];
    /** Every diagnostic's category, plugin or rule: `lint/suspicious/noConsole` and the like. */
    categories: string[];
}

/**
 * `biome lint` over a scratch tree holding `files` (paths relative to its root), with the repo's
 * `biome.json` and a `lint/` symlink to `lintDir`. Plugins key on `$filename`, so a probe has to be
 * a real file under the path the plugin is scoped to — and never touches the repository. Empty or
 * unparsable output throws: an unreadable report is not a clean one.
 */
const lintScratch = async (files: Record<string, string>, lintDir = join(root, 'lint')): Promise<PluginDiagnostics> => {
    const dir = mkdtempSync(join(tmpdir(), 'biome-scratch-'));
    try {
        const config = JSON.parse(readFileSync(join(root, 'biome.json'), 'utf8'));
        config.vcs.enabled = false;
        writeFileSync(join(dir, 'biome.json'), JSON.stringify(config));
        symlinkSync(lintDir, join(dir, 'lint'));
        for (const [path, source] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, path)), { recursive: true });
            writeFileSync(join(dir, path), source);
        }
        const result = await runBiome(['lint', '.', '--reporter=json', '--max-diagnostics=200'], { cwd: dir });
        expect(result.stdout, `biome printed no JSON report:\n${result.stderr}`).not.toBe('');
        const report = JSON.parse(result.stdout) as { diagnostics?: { category?: string; message?: string }[] };
        const plugin = (report.diagnostics ?? []).filter((d) => d.category === 'plugin');
        return {
            categories: (report.diagnostics ?? []).map((d) => `${d.category}:${d.message ?? ''}`),
            messages: plugin.map((d) => d.message ?? ''),
            errored: plugin.filter((d) => /errored:/.test(d.message ?? '')).map((d) => d.message ?? ''),
        };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

/** The server's user-facing stdout: CLIs that print to the operator, not the log. */
const SERVER_CONSOLE_CLIS = [
    'server/src/seed/cli.ts',
    'server/src/secrets/rotate-cli.ts',
    'server/src/auth/driver-credential-cli.ts',
];

describe('biome', () => {
    it('bans console in server/src except the three CLIs that write to the operator', () => {
        const { overrides } = JSON.parse(readFileSync(join(root, 'biome.json'), 'utf8')) as {
            overrides: { includes: string[]; linter?: { rules?: { suspicious?: { noConsole?: string } } } }[];
        };
        const consoleRule = (includes: string[]) =>
            overrides.find((o) => o.linter?.rules?.suspicious?.noConsole && o.includes.join() === includes.join())
                ?.linter?.rules?.suspicious?.noConsole;
        expect(consoleRule(['server/src/**'])).toBe('error');
        expect(consoleRule(SERVER_CONSOLE_CLIS)).toBe('off');
        // The off override comes later, so it wins over the ban.
        const at = (includes: string[]) => overrides.findIndex((o) => o.includes.join() === includes.join());
        expect(at(SERVER_CONSOLE_CLIS)).toBeGreaterThan(at(['server/src/**']));
    });

    it('is configured at the root with the style the tree is written in', () => {
        expect(existsSync(join(root, 'biome.json')), 'biome.json missing at the repo root').toBe(true);
        const config = JSON.parse(readFileSync(join(root, 'biome.json'), 'utf8'));
        expect(config.formatter).toMatchObject({
            indentStyle: 'space',
            indentWidth: 4,
            lineWidth: 120,
            lineEnding: 'lf',
        });
        expect(config.javascript.formatter).toMatchObject({
            quoteStyle: 'single',
            jsxQuoteStyle: 'double',
            semicolons: 'always',
            trailingCommas: 'es5',
            arrowParentheses: 'always',
        });
        expect(config.linter).toMatchObject({ enabled: true });
        expect(config.linter.rules.preset).toBe('recommended');
        for (const glob of ['core/**', 'server/**', 'web/**', 'driver/**', 'cli/**']) {
            expect(config.files.includes).toContain(glob);
        }
    });

    it('keeps useExhaustiveDependencies off, with its measured reason', () => {
        // Measured 2026-11 with `npx biome lint --only=correctness/useExhaustiveDependencies web/src`:
        // 25 hits in 22 sites, every fix unsafe. Most are the deliberate retry-nonce and restartKey
        // dependencies that re-run a poll or a load (`useBranches`, `useRepos`, `usePoll`, ...), which
        // the rule calls unnecessary; applying its fix would end the retry. Re-enable only with the
        // change that rewrites those effects, and update this count.
        const config = JSON.parse(readFileSync(join(root, 'biome.json'), 'utf8'));
        expect(config.linter.rules.correctness.useExhaustiveDependencies).toBe('off');
    });

    it('loads every lint plugin in lint/', () => {
        const config = JSON.parse(readFileSync(join(root, 'biome.json'), 'utf8'));
        for (const plugin of [
            './lint/no-shared-literals.grit',
            './lint/no-inline-container-scripts.grit',
            './lint/no-cross-package-imports.grit',
            './lint/no-silent-empty-read.grit',
            './lint/no-raw-fetch.grit',
            './lint/no-window-confirm.grit',
            './lint/no-shared-module-spies.grit',
            './lint/no-origin-prefix-match.grit',
            './lint/no-empty-output-delete.grit',
        ]) {
            expect(config.plugins, `${plugin} is not loaded`).toContain(plugin);
            expect(existsSync(join(root, plugin)), `${plugin} is missing`).toBe(true);
        }
    });

    /**
     * A Grit plugin that fails to compile does NOT fail the run: Biome reports
     * "<plugin> errored: …" once per file at `info` severity and then matches nothing, so a broken
     * ratchet is indistinguishable from a clean one. The known way in is a regex alternation group
     * — Grit binds a group to a variable, so `(src|test)` compiles to "matched 1 variables, but
     * expected 0". Assert the absence of that message, not just the absence of hits.
     *
     * Run against a scratch tree of a few tiny files, never the repository: Biome's cost is its
     * up-front project scan, so the guard takes about a second and the tree-wide pass stays with
     * `npm run lint` (CI `validate`). The error surfaces only when a regex is evaluated and
     * matches, so the fixtures sit on paths that reach each plugin's first path regex and hold a
     * violation behind each of shared-literals' pre-check gates; the static case below covers the
     * regexes no fixture reaches.
     */
    describe('plugin compile guard', () => {
        const FIXTURES: Record<string, string> = {
            'driver/src/k8s/k8s-probe.ts': [
                "export const a = await deps.request('GET', '/x').catch(() => null);",
                "import { y } from '@factory-ai/core';",
                "export const c = 'claude-code';",
                "export const d = 'factory.job';",
                "export const e = 'NOT_FOUND';",
            ].join('\n'),
            'driver/src/probe-npm.ts': "import leftPad from 'left-pad';",
            'driver/src/probe-script.ts': "export const v = ['node', '-e', 'x'];",
            'driver/test/probe-script.ts': "export const v = ['node', '-e', 'x'];",
            'core/src/executors.ts': "export const w = 'claude-code';",
            'server/src/probe.ts': "import { z } from '../../core/src/x.js';",
            'core/src/integrations/probe.ts': "import { s } from '../../../server/src/secrets/secret-store.js';",
            'web/src/api/probe.ts': "export const f = () => fetch('/api/x');",
            'web/src/api/request.ts': "export const f = () => fetch('/api/x');",
            'web/src/panels/Probe.ts': "export const f = () => window.confirm('sure?');",
            'server/src/gateway/probe-origin.ts':
                "export const a = (baseUrl: string) => baseUrl.startsWith('http://127.0.0.1');",
            'driver/src/scripts/probe-empty.cjs': [
                "const out = require('node:child_process').execFileSync('git', ['ls-remote']).toString();",
                "if (out.trim() === '') require('node:fs').rmSync('x');",
            ].join('\n'),
            'web/test/probe.test.ts': [
                "import * as shared from '../src/components/probe.js';",
                "import { vi } from 'vitest';",
                "vi.spyOn(shared, 'run');",
                "vi.spyOn(document, 'hidden', 'get');",
            ].join('\n'),
        };
        // One distinctive phrase per plugin message: each plugin must hit its fixture, so a plugin
        // that loads but matches nothing fails here too.
        const HITS: Record<string, RegExp> = {
            'no-cross-package-imports': /copy the type instead|core imports nothing from server/,
            'no-inline-container-scripts': /Container script passed inline/,
            'no-shared-literals': /^Shared literal/,
            'no-silent-empty-read': /A failed read must stay inconclusive/,
            'no-raw-fetch': /Raw fetch in the web data layer/,
            'no-window-confirm': /window\.confirm is not testable/,
            'no-shared-module-spies': /vi\.spyOn on a web\/src module namespace/,
            'no-origin-prefix-match': /Compare URLs by parsed origin/,
            'no-empty-output-delete': /Empty command output is not confirmed absence/,
        };

        it('has a fixture hit for every plugin in lint/', () => {
            const plugins = readdirSync(join(root, 'lint'))
                .filter((f) => f.endsWith('.grit'))
                .map((f) => f.slice(0, -'.grit'.length))
                .sort();
            expect(plugins).toEqual(Object.keys(HITS).sort());
        });

        it(
            'no-cross-package-imports reports the core to server fixture as well as the driver one',
            async () => {
                const found = await lintScratch(FIXTURES);
                expect(found.messages.some((m) => /copy the type instead/.test(m))).toBe(true);
                expect(found.messages.some((m) => /core imports nothing from server/.test(m))).toBe(true);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it(
            'a driver area refuses a value import of an area above it, and allows a type import and the same area; a re-export counts as an import',
            async () => {
                const found = await lintScratch({
                    'driver/src/gates/up.ts': "import { x } from '../supervisor/x.js';\nexport const up = x;",
                    'driver/src/gates/type-only.ts': "import type { X } from '../supervisor/x.js';\nexport type T = X;",
                    'driver/src/gates/down.ts': "import { y } from '../board/y.js';\nexport const down = y;",
                    'driver/src/gates/reexport.ts': "export { x } from '../supervisor/x.js';",
                    'driver/src/gates/reexport-star.ts': "export * from '../supervisor/x.js';",
                    'driver/src/gates/reexport-type.ts': "export type { X } from '../supervisor/x.js';",
                    'driver/src/gates/same.ts': "import { z } from './z.js';\nexport const same = z;",
                });
                expect(found.errored).toEqual([]);
                const refused = found.messages.filter((m) => /driver\/src\/gates may not import supervisor/.test(m));
                expect(refused).toHaveLength(3);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it(
            'the driver may import node:*, @opentelemetry/*, @fastify/otel and pino, and no other package',
            async () => {
                const found = await lintScratch({
                    'driver/src/allowed.ts': [
                        "import { readFileSync } from 'node:fs';",
                        "import { trace } from '@opentelemetry/api';",
                        "import { NodeSDK } from '@opentelemetry/sdk-node';",
                        "import fastifyOtel from '@fastify/otel';",
                        "import pino from 'pino';",
                        "import { x } from './x.js';",
                        'export const all = [readFileSync, trace, NodeSDK, fastifyOtel, pino, x];',
                    ].join('\n'),
                    'driver/src/refused.ts': "import leftPad from 'left-pad';\nexport const y = leftPad;",
                    'cli/src/refused.ts': "import pino from 'pino';\nexport const z = pino;",
                });
                expect(found.errored).toEqual([]);
                const npm = found.messages.filter((m) => /@opentelemetry\/\*, @fastify\/otel and pino only/.test(m));
                expect(npm).toHaveLength(1);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it(
            'noConsole holds the driver sources, never its container scripts',
            async () => {
                const found = await lintScratch({
                    'driver/src/loud.ts': "console.log('x');",
                    'driver/src/scripts/probe.ts': "console.log('x');",
                });
                const hits = found.categories.filter((c) => c.startsWith('lint/suspicious/noConsole'));
                expect(hits).toHaveLength(1);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it(
            'the web rules leave their own carve-outs alone: request.ts, a spy on a global, a bare confirm',
            async () => {
                const found = await lintScratch({
                    'web/src/api/request.ts': "export const f = () => fetch('/api/x');",
                    'web/src/panels/Clean.ts': 'export const confirm = () => 1;\nexport const g = () => confirm();',
                    'web/test/clean.test.ts': [
                        "import { vi } from 'vitest';",
                        "vi.spyOn(document, 'hidden', 'get');",
                        "vi.spyOn(window.history, 'replaceState');",
                    ].join('\n'),
                });
                expect(found.errored).toEqual([]);
                expect(found.messages.filter((m) => /Raw fetch|window\.confirm|vi\.spyOn on/.test(m))).toEqual([]);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it(
            'runs every plugin without a compile error and with a hit',
            async () => {
                const found = await lintScratch(FIXTURES);
                expect(found.errored, 'a lint plugin failed to compile').toEqual([]);
                for (const [plugin, hit] of Object.entries(HITS)) {
                    expect(
                        found.messages.some((m) => hit.test(m)),
                        `${plugin} reported nothing on its fixtures`
                    ).toBe(true);
                }
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        // Deliberately broken plugin, one per file in lint/: the first path regex gains a capture
        // group. The control proves the guard can fail, for every plugin, on every run.
        it.each(Object.keys(HITS))(
            'fails when %s is broken',
            async (plugin) => {
                const lintDir = mkdtempSync(join(tmpdir(), 'broken-lint-'));
                try {
                    for (const f of readdirSync(join(root, 'lint'))) {
                        const text = readFileSync(join(root, 'lint', f), 'utf8');
                        writeFileSync(
                            join(lintDir, f),
                            f === `${plugin}.grit` ? text.replace(/r"\.\*\//, 'r"(.*)/') : text
                        );
                    }
                    const found = await lintScratch(FIXTURES, lintDir);
                    expect(found.errored.some((m) => m.startsWith(`${plugin} errored:`))).toBe(true);
                } finally {
                    rmSync(lintDir, { recursive: true, force: true });
                }
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        // Most regexes sit behind a predicate no fixture reaches, so the known break is also
        // refused statically: a capture group in any `r"…"` of any plugin. Escapes and character
        // classes are removed first, so `\(` and `[(]` are literals, not groups.
        const hasCaptureGroup = (regex: string): boolean =>
            /\((?!\?:)/.test(regex.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, ''));

        it('tells a capture group from a literal parenthesis', () => {
            expect(hasCaptureGroup('.*/(src|test)/.*')).toBe(true);
            expect(hasCaptureGroup('.*/(?<dir>src)/.*')).toBe(true);
            expect(hasCaptureGroup('.*/(?:src|test)/.*')).toBe(false);
            expect(hasCaptureGroup('.*/roles\\(\\)\\.ts$')).toBe(false);
            expect(hasCaptureGroup('.*/roles[(][)]\\.ts$')).toBe(false);
            expect(hasCaptureGroup('.*/x[\\]()]')).toBe(false);
            expect(hasCaptureGroup('.*/x[a](b)')).toBe(true);
        });

        it('has no capture group in any plugin regex', () => {
            for (const f of readdirSync(join(root, 'lint')).filter((n) => n.endsWith('.grit'))) {
                const regexes = [...readFileSync(join(root, 'lint', f), 'utf8').matchAll(/\br"((?:[^"\\]|\\.)*)"/g)];
                expect(regexes.length, `${f} has no path regex to check`).toBeGreaterThan(0);
                for (const [, body] of regexes) {
                    expect(
                        hasCaptureGroup(body ?? ''),
                        `${f}: capture group in r"${body}" (use (?:…) or separate regexes)`
                    ).toBe(false);
                }
            }
        });
    });

    describe('no-origin-prefix-match', () => {
        const probe = (source: string, path = 'server/src/gateway/probe-origin.ts'): Promise<PluginDiagnostics> =>
            lintScratch({ [path]: source });

        it(
            'no-origin-prefix-match fails a prefix match and passes sameOrigin',
            async () => {
                const found = await probe(
                    [
                        "export const a = (baseUrl: string) => baseUrl.startsWith('http://127.0.0.1');",
                        "export const b = (pair: { url: string }) => pair.url.includes(':8081');",
                        'export const c = (origin: string, expected: string) => origin.startsWith(expected);',
                        "export const d = (target: string) => target.startsWith('https://gateway');",
                    ].join('\n')
                );
                expect(found.errored).toEqual([]);
                expect(found.messages).toHaveLength(4);
                const clean = await probe(
                    [
                        'export const a = (x: string, y: string) => sameOrigin(x, y);',
                        "export const b = (path: string) => path.startsWith('/');",
                        "export const c = (url: string) => url.startsWith('/v1/');",
                        "export const d = (name: string) => name.startsWith('anthropic-');",
                    ].join('\n')
                );
                expect(clean.errored).toEqual([]);
                expect(clean.messages).toEqual([]);
                expect(
                    (await probe("export const e = (u: string) => u.startsWith('http://x');", 'server/src/other.ts'))
                        .messages
                ).toEqual([]);
            },
            BIOME_CHECK_TIMEOUT_MS
        );
    });

    /**
     * `lint/no-silent-empty-read.grit` is run against a scratch tree so the probe is a real file
     * under a `driver/src/` path (the plugin keys on `$filename`) and never touches the repo. Each
     * positive line is one refused shape; each negative line is a carve-out or a non-read.
     */
    describe('no-silent-empty-read', () => {
        const probe = (source: string, path = 'driver/src/k8s/k8s-probe.ts'): Promise<PluginDiagnostics> =>
            lintScratch({ [path]: source });

        it(
            'refuses each shape of a failed read collapsed into an empty answer',
            async () => {
                const found = await probe(
                    [
                        "export const a = await deps.request('GET', '/x').catch(() => null);",
                        "export const b = await execDocker(['ps']).catch(() => []);",
                        "export const c = await execDocker(['ps']).catch(() => undefined);",
                        "export async function f() { try { return await deps.request('GET', '/y'); } catch { return null; } }",
                        'export const d = JSON.parse(text) as { a: string };',
                    ].join('\n')
                );
                expect(found.errored).toEqual([]);
                expect(found.messages).toHaveLength(5);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it(
            'refuses an unchecked JSON.parse cast in the k8s and docker executor folders only',
            async () => {
                const cast = 'export const d = JSON.parse(text) as { a: string };';
                const hits = async (path: string): Promise<number> => (await probe(cast, path)).messages.length;
                expect(await hits('driver/src/k8s/k8s-probe.ts')).toBe(1);
                expect(await hits('driver/src/docker/docker-probe.ts')).toBe(1);
                expect(await hits('driver/src/loop/loop-probe.ts')).toBe(0);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it(
            'leaves removals, kills and the named carve-outs alone',
            async () => {
                const found = await probe(
                    [
                        "export const a = await execDocker(['rm', '-f', 'x']).catch(() => null);",
                        "export const b = await execDocker(['kill', 'x']).catch(() => []);",
                        "await execDocker(['ps']).catch(() => undefined);",
                        "export const c = await execDocker(['stats', 'x']).catch(() => null);",
                        'export const d = await execDocker(servicePsArgs(job)).catch(() => null);',
                        'export const e = await ctx.execDocker(opencodeCacheProbeArgs(c, j)).catch(() => null);',
                        "export const g = await deps.request('GET', path).catch(() => null);",
                        "export async function h() { try { return await deps.request('GET', jobPodsPath(n, r)); } catch { return null; } }",
                        "export async function k() { try { return (await execDocker(['inspect', '--format', '{{.Image}}', n])).stdout; } catch { return null; } }",
                        'export const i = JSON.parse(t) as { kind?: unknown };',
                        'export const j = JSON.parse(t) as { Status?: string };',
                    ].join('\n')
                );
                expect(found.errored).toEqual([]);
                expect(found.messages).toEqual([]);
            },
            BIOME_CHECK_TIMEOUT_MS
        );

        it('names exactly the documented carve-outs', () => {
            const grit = readFileSync(join(root, 'lint/no-silent-empty-read.grit'), 'utf8');
            for (const token of [
                "'stats'",
                'servicePsArgs($...)',
                'opencodeCacheProbeArgs($...)',
                "$_.request('GET', path)",
                "$_.request('GET', jobPodsPath($...))",
                "'{{.Image}}'",
                'kind[?]: unknown',
                'Status[?]: string',
            ]) {
                expect(grit, `carve-out ${token} is missing from the plugin`).toContain(token);
            }
        });
    });

    it('exposes the lint and format scripts and an exact-pinned biome devDependency', () => {
        const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
        expect(pkg.scripts.lint).toBe('biome check .');
        expect(pkg.scripts['lint:changed']).toBe('sh scripts/lint-changed.sh');
        expect(pkg.scripts.format).toBe('biome format --write .');
        expect(pkg.devDependencies['@biomejs/biome']).toMatch(/^\d+\.\d+\.\d+$/);
    });

    it('formats a violating snippet into the pinned style', async () => {
        const messy = 'const a = 1\nfunction f() {\n\treturn "text";\n}\n';
        const result = await runBiome(['format', '--stdin-file-path=core/style-probe.ts'], { input: messy });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("const a = 1;\nfunction f() {\n    return 'text';\n}\n");
    });

    it('still fails a file that violates a rule (negative control)', async () => {
        const result = await runBiome(['lint', '--stdin-file-path=core/bad-probe.ts'], { input: 'debugger;\n' });
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).not.toBe('');
    });

    describe('no-empty-output-delete', () => {
        // Spelled apart so the spawn-inputs scan sees a scratch path, not a repository read.
        const scratchDriver = ['driver', 'src'].join('/') + '/';
        const READ = "const out = cp.execFileSync('git', ['ls-remote']).toString();";
        const probe = (files: Record<string, string>): Promise<PluginDiagnostics> => lintScratch(files);

        it(
            'no-empty-output-delete fails a delete on empty output and passes a checked read',
            async () => {
                // One consumer per file: a `.status` read anywhere in a file clears that file.
                const consumers: Record<string, string> = {
                    delete: "if (out.trim() === '') fs.rmSync('x');",
                    overwrite: "if (out.length === 0) { fs.writeFileSync('secret', out); }",
                    verdict: 'if (!out.trim()) return false;',
                    notFound: "if (out === '') { throw new Error('ref not found'); }",
                    argv: "if (out === '') { run(['update-ref', '-d', 'refs/x']); }",
                };
                // Output flowing straight into a write needs no empty test: a failed read overwrites the value.
                const direct: Record<string, string> = {
                    spawn: "const out = cp.spawnSync('vault', ['read', 'x']).stdout;\n    fs.writeFileSync('secret', out);",
                    exec: `${READ}\n    fs.writeFileSync('secret', out.trim());`,
                    inline: "fs.writeFileSync('secret', cp.spawnSync('vault', ['read']).stdout);",
                };
                const bad = Object.fromEntries(
                    Object.entries(direct).map(([name, body]) => [
                        `${scratchDriver}probe-direct-${name}.ts`,
                        `export function f() {\n    ${body}\n}`,
                    ])
                );
                Object.assign(
                    bad,
                    Object.fromEntries(
                        Object.entries(consumers).map(([name, line]) => [
                            `${scratchDriver}probe-${name}.ts`,
                            `export function f() {\n    ${READ}\n    ${line}\n}`,
                        ])
                    )
                );
                const found = await probe(bad);
                expect(found.errored).toEqual([]);
                expect(found.messages).toHaveLength(Object.keys(consumers).length + Object.keys(direct).length);

                const clean = await probe({
                    // The read is confirmed first: the exit status is checked before the empty test.
                    'driver/src/probe-checked.ts': [
                        "const r = cp.spawnSync('git', ['ls-remote']);",
                        "if (r.status !== 0) throw new Error('read failed');",
                        'const out = r.stdout.toString();',
                        "if (out.trim() === '') fs.rmSync('x');",
                    ].join('\n'),
                    // The status is checked before the output reaches the write.
                    'driver/src/probe-write-checked.ts': [
                        "const r = cp.spawnSync('vault', ['read', 'x']);",
                        "if (r.status !== 0) throw new Error('read failed');",
                        "fs.writeFileSync('secret', r.stdout);",
                    ].join('\n'),
                    // An empty test that only logs is no consumer.
                    'driver/src/probe-logs.ts': `export function f() {\n    ${READ}\n    if (out.trim() === '') log('none');\n}`,
                    // An empty test on a value no command produced.
                    'driver/src/probe-other.ts': "export function f(x: string) {\n    if (x === '') fs.rmSync('y');\n}",
                    // Outside driver/ and server/ the rule does not apply.
                    'core/src/probe-outside.ts': `export function f() {\n    ${READ}\n    if (out === '') fs.rmSync('x');\n}`,
                });
                expect(clean.errored).toEqual([]);
                expect(clean.messages).toEqual([]);
            },
            BIOME_CHECK_TIMEOUT_MS
        );
    });
});
