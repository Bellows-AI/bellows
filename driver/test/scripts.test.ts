import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitProbeScript, prSummaryScript, taskCheckoutScript } from '../src/publish/publish.js';
import { taskInitScript } from '../src/task-volume.js';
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

    it('holds no credential-helper code in the sync and restore scripts', () => {
        for (const name of ['task-checkout.cjs', 'checkpoint-restore.cjs']) {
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
