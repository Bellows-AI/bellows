import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitProbeScript, prSummaryScript, taskCheckoutScript } from '../src/publish/publish.js';
import { taskInitScript } from '../src/task-volume.js';
import {
    BODY_MAX,
    DIFF_HUNK_MAX,
    ERROR_MAX,
    GENERAL_LIMIT,
    INLINE_LIMIT,
    PLAN_BYTES_MAX,
    PLAN_TARGETS_MAX,
    REVIEWS_LIMIT,
    THREADS_LIMIT,
    THREAD_COMMENTS_LIMIT,
    TOTAL_OUTPUT_BYTES,
    TRUNCATED_MARKER,
    reviewCollectScript,
    reviewReplyScript,
} from '../src/review/review.js';
import {
    ARG_SAFE_BYTES,
    MAX_ARG_STRLEN,
    attachmentExtractScript,
    attachmentFetchScript,
    bindingWriteScript,
    checkpointRestoreScript,
    checkpointScript,
    replayDiffScript,
    gitHardenScript,
    claudeTurnsScript,
    gateGithubScript,
    gateLoopScript,
    reviewLoopScript,
    gateShellScript,
    opencodeCacheProbeScript,
    opencodeReadoutScript,
    serviceGenerationBumpScript,
    serviceGenerationProbeScript,
    nodeEvalArgv,
    nodeEvalBootstrapScript,
    supervisorScript,
} from '../src/container-scripts.js';
import { HELPER_REGISTRY } from '../src/supervisor/helpers.js';
import { REVIEW_COLLECT_PROBE_ID, REVIEW_REPLY_PROBE_ID } from '../src/review/review-helpers.js';
import { SCRIPTS_DIR, pathOf } from './fixtures/scripts-support.js';

/**
 * The scripts this driver hands to containers are REAL FILES under `driver/src/scripts/`, read at
 * load time and passed to the container by argv — never inline template strings in the TS source,
 * and never by mounting a path (the driver has no host path into a named volume). This suite is
 * the seam between the two halves: the files must exist, must PARSE (a syntax error here is a
 * container-only failure otherwise — every runner that would have executed the script burns its
 * attempt instead), and the TS-side constants must be exactly their file's content, so a pin on a
 * constant is a pin on the artifact the container runs.
 *
 * The behavior of each script — the credential helper, the opencode/claude-turns readouts, the
 * task checkout — is exercised in its own sibling file (`scripts-*.test.ts`, split out for the
 * line-count cap); this file keeps only the parity/parse checks that cover every script at once.
 */

/** Every script file, with the checker that gates its syntax. */
const FILES: [string, 'node' | 'sh'][] = [
    ['git-probe.cjs', 'node'],
    ['task-checkout.cjs', 'node'],
    ['task-init.sh', 'sh'],
    ['git-review-snapshot.cjs', 'node'],
    ['operation-ledger.cjs', 'node'],
    ['pr-summary.cjs', 'node'],
    ['opencode-readout.cjs', 'node'],
    ['claude-turns.cjs', 'node'],
    ['source-scan.cjs', 'node'],
    ['claude-export.cjs', 'node'],
    ['supervisor.cjs', 'node'],
    ['node-eval-bootstrap.cjs', 'node'],
    ['git-harden.cjs', 'node'],
    ['checkpoint.cjs', 'node'],
    ['replay-diff.cjs', 'node'],
    ['checkpoint-restore.cjs', 'node'],
    ['attachment-fetch.cjs', 'node'],
    ['attachment-extract.cjs', 'node'],
    ['skill-install.cjs', 'node'],
    ['opencode-cache-probe.cjs', 'node'],
    ['gate-shell.sh', 'sh'],
    ['gate-github.sh', 'sh'],
    ['dockerd-start.sh', 'sh'],
    // `sh -n` below only parses it: the gate loop is never run outside its container
    // (scripts-gate-loop.test.ts says why).
    ['gate-loop.sh', 'sh'],
    ['review-loop.sh', 'sh'],
    ['service-generation-probe.sh', 'sh'],
    ['service-generation-bump.sh', 'sh'],
    ['binding-write.sh', 'sh'],
    ['review-collect.cjs', 'node'],
    ['review-reply.cjs', 'node'],
    ['helper-noop.cjs', 'node'],
    ['merge-conflict-probe.cjs', 'node'],
    ['review-collect-probe-prelude.cjs', 'node'],
    ['review-collect-probe-postlude.cjs', 'node'],
    ['review-reply-probe-middle.cjs', 'node'],
    ['review-reply-probe-postlude.cjs', 'node'],
];

describe('the container scripts', () => {
    it('ships exactly the scripts the driver loads, and nothing else', () => {
        // The build copies this directory wholesale (driver/package.json), so the directory IS
        // the contract: a file here is a file in the image, and a stray one would ship too.
        expect(readdirSync(SCRIPTS_DIR).sort()).toEqual(FILES.map(([name]) => name).sort());
    });

    // Issue #769: the board resolves `.bellows.yaml` at claim time, so no container reads it out.
    it('ships no .bellows.yaml readout script', () => {
        expect(readdirSync(SCRIPTS_DIR).filter((name) => /bellows/.test(name))).toEqual([]);
    });

    it('ships no git credential-helper script', async () => {
        expect(existsSync(pathOf('credential-helper.sh'))).toBe(false);
        expect(Object.keys(await import('../src/publish/publish.js'))).not.toContain('CREDENTIAL_HELPER');
    });

    it('holds no credential-helper code in the sync, restore and conflict-probe scripts', () => {
        for (const name of ['task-checkout.cjs', 'checkpoint-restore.cjs', 'merge-conflict-probe.cjs']) {
            const src = readFileSync(pathOf(name), 'utf8');
            for (const word of ['CRED_HELPER', 'CREDENTIAL_HELPER', 'credential.helper', 'followRedirects']) {
                expect(src, `${name} names ${word}`).not.toContain(word);
            }
        }
    });

    it.each(FILES)('%s parses', (name, runtime) => {
        const path = pathOf(name);
        expect(readFileSync(path, 'utf8').trim().length).toBeGreaterThan(0);
        if (runtime === 'node') {
            // --check parses only; it executes nothing, so a script here is safe to compile-check.
            execFileSync('node', ['--check', path], { stdio: 'ignore' });
        } else {
            execFileSync('sh', ['-n', path], { stdio: 'ignore' });
        }
    });

    // Loader parity: the constant a docker/k8s argv builder passes must be byte-identical to the
    // file on disk — otherwise the pins above guard a string nobody runs.
    it('loads every script from its file, byte for byte', () => {
        expect(gitProbeScript).toBe(readFileSync(pathOf('git-probe.cjs'), 'utf8'));
        expect(taskCheckoutScript).toBe(readFileSync(pathOf('task-checkout.cjs'), 'utf8'));
        expect(taskInitScript).toBe(readFileSync(pathOf('task-init.sh'), 'utf8'));
        expect(prSummaryScript).toBe(readFileSync(pathOf('pr-summary.cjs'), 'utf8'));
        expect(opencodeReadoutScript).toBe(readFileSync(pathOf('opencode-readout.cjs'), 'utf8'));
        expect(claudeTurnsScript).toBe(readFileSync(pathOf('claude-turns.cjs'), 'utf8'));
        expect(checkpointScript).toBe(readFileSync(pathOf('checkpoint.cjs'), 'utf8'));
        expect(replayDiffScript).toBe(readFileSync(pathOf('replay-diff.cjs'), 'utf8'));
        expect(gitHardenScript).toBe(readFileSync(pathOf('git-harden.cjs'), 'utf8'));
        expect(checkpointRestoreScript).toBe(readFileSync(pathOf('checkpoint-restore.cjs'), 'utf8'));
        expect(attachmentFetchScript).toBe(readFileSync(pathOf('attachment-fetch.cjs'), 'utf8'));
        expect(attachmentExtractScript).toBe(readFileSync(pathOf('attachment-extract.cjs'), 'utf8'));
        expect(opencodeCacheProbeScript).toBe(readFileSync(pathOf('opencode-cache-probe.cjs'), 'utf8'));
        expect(gateShellScript).toBe(readFileSync(pathOf('gate-shell.sh'), 'utf8'));
        expect(gateLoopScript).toBe(readFileSync(pathOf('gate-loop.sh'), 'utf8'));
        expect(gateGithubScript).toBe(readFileSync(pathOf('gate-github.sh'), 'utf8'));
        expect(reviewLoopScript).toBe(readFileSync(pathOf('review-loop.sh'), 'utf8'));
        expect(serviceGenerationProbeScript).toBe(readFileSync(pathOf('service-generation-probe.sh'), 'utf8'));
        expect(serviceGenerationBumpScript).toBe(readFileSync(pathOf('service-generation-bump.sh'), 'utf8'));
        expect(bindingWriteScript).toBe(readFileSync(pathOf('binding-write.sh'), 'utf8'));
        expect(reviewCollectScript).toBe(readFileSync(pathOf('review-collect.cjs'), 'utf8'));
        expect(reviewReplyScript).toBe(readFileSync(pathOf('review-reply.cjs'), 'utf8'));
        expect(HELPER_REGISTRY.get('noop')?.scriptBody).toBe(readFileSync(pathOf('helper-noop.cjs'), 'utf8'));
        expect(HELPER_REGISTRY.get('merge-conflict-probe')?.scriptBody).toBe(
            readFileSync(pathOf('merge-conflict-probe.cjs'), 'utf8')
        );
    });

    // The github-review-reconcile block's two helpers are COMPOSED bodies, never a
    // single file's content — driver/src/review/review-helpers.ts assembles each from real adapter files
    // plus the unmodified review-collect.cjs/review-reply.cjs, joined with the bare `{ }` blocks
    // that keep the embedded script's own top-level names from colliding with the adapter's own.
    // This pin is on the ASSEMBLY, not just the pieces: a byte drift in either adapter file, or in
    // how review-helpers.ts joins them, fails here rather than only surfacing as a container-only
    // parse or scope error.
    it('assembles the review-block helper bodies from their real files, byte for byte', () => {
        const read = (name: string): string => readFileSync(pathOf(name), 'utf8');
        const collectBody = [
            read('review-collect-probe-prelude.cjs'),
            '{',
            read('review-collect.cjs'),
            '}',
            read('review-collect-probe-postlude.cjs'),
        ].join('\n');
        expect(HELPER_REGISTRY.get(REVIEW_COLLECT_PROBE_ID)?.scriptBody).toBe(collectBody);

        const replyBody = [
            read('review-collect-probe-prelude.cjs'),
            '{',
            read('review-collect.cjs'),
            '}',
            read('review-reply-probe-middle.cjs'),
            'if (!__reviewReplyProbeSkip) {',
            read('review-reply.cjs'),
            '}',
            read('review-reply-probe-postlude.cjs'),
        ].join('\n');
        expect(HELPER_REGISTRY.get(REVIEW_REPLY_PROBE_ID)?.scriptBody).toBe(replyBody);
    });

    // The review scripts are not yet loaded by any argv builder, so a byte pin through a
    // (dormant) constant is the whole seam. The caps they enforce are duplicated as literals in
    // the scripts AND as the exported constants this module hands to orchestration: a cap drift
    // in either direction changes what a container truncates versus what the planner promises, so
    // the shared caps have to agree literal by literal.
    it('pins the review cap literals to the exported constants', () => {
        const capsOf = (name: string): Record<string, string> => {
            const src = readFileSync(pathOf(name), 'utf8');
            const caps: Record<string, string> = {};
            for (const m of src.matchAll(/^const ([A-Z_]+) = (.+);$/gm)) caps[m[1]!] = m[2]!;
            return caps;
        };
        const evalCap = (rhs: string): unknown => new Function(`return (${rhs})`)();
        const collect = capsOf('review-collect.cjs');
        const reply = capsOf('review-reply.cjs');
        const collectOnly: Array<[string, unknown]> = [
            ['BODY_MAX', BODY_MAX],
            ['DIFF_HUNK_MAX', DIFF_HUNK_MAX],
            ['GENERAL_LIMIT', GENERAL_LIMIT],
            ['INLINE_LIMIT', INLINE_LIMIT],
            ['REVIEWS_LIMIT', REVIEWS_LIMIT],
            ['THREADS_LIMIT', THREADS_LIMIT],
            ['THREAD_COMMENTS_LIMIT', THREAD_COMMENTS_LIMIT],
            ['TOTAL_OUTPUT_BYTES', TOTAL_OUTPUT_BYTES],
        ];
        const replyOnly: Array<[string, unknown]> = [
            ['PLAN_TARGETS_MAX', PLAN_TARGETS_MAX],
            ['PLAN_BYTES_MAX', PLAN_BYTES_MAX],
        ];
        const shared: Array<[string, unknown]> = [
            ['ERROR_MAX', ERROR_MAX],
            ['TRUNCATED_MARKER', TRUNCATED_MARKER],
        ];
        const check = (caps: Record<string, string>, name: string, value: unknown, where: string) => {
            expect(caps[name], `${name} in ${where}`).toBeDefined();
            expect(evalCap(caps[name]!), `${name} in ${where}`).toEqual(value);
        };
        for (const [name, value] of collectOnly) check(collect, name, value, 'collect');
        for (const [name, value] of replyOnly) check(reply, name, value, 'reply');
        for (const [name, value] of shared) {
            check(collect, name, value, 'collect');
            check(reply, name, value, 'reply');
        }
        expect(collect.TOTAL_OUTPUT_BYTES).toBe('262144');
        // The GraphQL thread pagination is untyped in the scripts: the collect script interpolates
        // the constant into its query, the reply script writes the resolved number; pin both to
        // THREADS_LIMIT (the collect file text is 'first: ${THREADS_LIMIT}', not the number).
        expect(readFileSync(pathOf('review-collect.cjs'), 'utf8')).toContain(`first: \${THREADS_LIMIT}`);
        expect(readFileSync(pathOf('review-reply.cjs'), 'utf8')).toContain(`first: ${THREADS_LIMIT}`);
    });
});

// The loops' heartbeat runs alone here, never the loop itself: `serve` kills every process of its uid.
describe('the loop heartbeats', () => {
    const beatOf = (script: string) => {
        const def = /^beat\(\) \{\n[\s\S]*?^\}$/m.exec(script)?.[0];
        if (!def) throw new Error('no beat() in the script');
        return def;
    };
    const beat = (script: string, box: string) =>
        spawnSync('sh', ['-c', `box=$1\n${beatOf(script)}\nbeat\necho survived`, 'sh', box], { encoding: 'utf8' });
    const unwritable = () => {
        const dir = mkdtempSync(join(tmpdir(), 'beat-'));
        writeFileSync(join(dir, 'plainfile'), '');
        return join(dir, 'plainfile', 'box');
    };

    for (const [name, script] of [
        ['review', reviewLoopScript],
        ['gate', gateLoopScript],
    ] as const) {
        it(`the ${name} loop's beat survives a mailbox it cannot write yet`, () => {
            const run = beat(script, unwritable());
            expect(run.status, run.stderr).toBe(0);
            expect(run.stdout).toContain('survived');
        });

        it(`the ${name} loop's beat writes the heartbeat once the mailbox is writable`, () => {
            const box = mkdtempSync(join(tmpdir(), 'beat-'));
            const before = Date.now() - 1_000;
            const run = beat(script, box);
            expect(run.status, run.stderr).toBe(0);
            expect(statSync(join(box, 'alive')).mtimeMs).toBeGreaterThanOrEqual(before);
        });
    }
});

describe('the argv cap', () => {
    // supervisor.cjs is the one script past the cap; it starts through nodeEvalArgv.
    const ROUTED = new Set(['supervisor.cjs']);
    const NUL = 1;

    it('keeps every container script passed by argv or env under half of MAX_ARG_STRLEN, and each argv element nodeEvalArgv makes for a larger one', () => {
        const over: string[] = [];
        const direct: [string, string][] = [
            ...readdirSync(SCRIPTS_DIR)
                .filter((name) => !ROUTED.has(name))
                .map((name): [string, string] => [name, readFileSync(pathOf(name), 'utf8')]),
            ...[...HELPER_REGISTRY].map(([id, d]): [string, string] => [`helper ${id}`, d.scriptBody]),
        ];
        for (const [name, text] of direct) {
            // exec counts the NUL, and an env entry is `NAME=value`: the longest env name is far under 1 KB.
            const bytes = Buffer.byteLength(`${'X'.repeat(64)}=${text}`) + NUL;
            if (bytes > ARG_SAFE_BYTES) over.push(`${name}: ${bytes} bytes`);
        }
        for (const name of ROUTED) {
            nodeEvalArgv(readFileSync(pathOf(name), 'utf8')).forEach((arg, i) => {
                const bytes = Buffer.byteLength(arg) + NUL;
                if (bytes > ARG_SAFE_BYTES) over.push(`${name} argv[${i}]: ${bytes} bytes`);
            });
        }
        expect(over).toEqual([]);
        expect(MAX_ARG_STRLEN).toBe(131_072);
        expect(ARG_SAFE_BYTES * 2).toBe(MAX_ARG_STRLEN);
    });

    it('splits on code points and rejoins the exact script', () => {
        const text = `${'a'.repeat(ARG_SAFE_BYTES - 1 - NUL)}${'—'.repeat(50_000)}`;
        const argv = nodeEvalArgv(text);
        expect(argv.slice(0, 4)).toEqual(['node', '-e', nodeEvalBootstrapScript, '--']);
        const chunks = argv.slice(4);
        expect(chunks.join('')).toBe(text);
        for (const chunk of chunks) {
            expect(Buffer.byteLength(chunk) + NUL).toBeLessThanOrEqual(ARG_SAFE_BYTES);
            expect(chunk).not.toContain('\ufffd');
        }
    });

    it('runs a script past MAX_ARG_STRLEN with require, module and a dash-led chunk, as node -e would', () => {
        const text = `/*${'x'.repeat(ARG_SAFE_BYTES - 2 - NUL)}--version */\n${'// pad\n'.repeat(25_000)}const path = require('node:path'); module.exports = { ok: 1 }; process.stdout.write(JSON.stringify({ base: path.basename('/a/b.txt'), argv: process.argv.length, exported: module.exports.ok, dash: '—' }))`;
        expect(Buffer.byteLength(text)).toBeGreaterThan(MAX_ARG_STRLEN);
        const result = spawnSync(process.execPath, nodeEvalArgv(text).slice(1), { encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ base: 'b.txt', argv: 1, exported: 1, dash: '—' });
    });

    it('loads the real supervisor through the bootstrap', () => {
        const result = spawnSync(process.execPath, nodeEvalArgv(supervisorScript).slice(1), {
            env: { ...process.env, SUPERVISOR_NO_MAIN: '1' },
            encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toBe('');
    });

    it.runIf(process.platform === 'linux')(
        'the plain node -e form of a script past the cap is refused by the kernel',
        () => {
            const result = spawnSync(process.execPath, ['-e', `//${'x'.repeat(MAX_ARG_STRLEN)}`]);
            expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe('E2BIG');
        }
    );
});
