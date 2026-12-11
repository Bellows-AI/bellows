import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile } from './fixtures/repo-files.js';

/**
 * The opencode image's auth-refusal marker (docker/opencode-executor/auth-refusal-tail.cjs), run natively against a
 * fabricated member log: only a stream error that is the run's LAST word and carries an explicit 401/403 or the
 * invalid-key type prints `FACTORY_PROVIDER_AUTH_REFUSED: <status> <message>`. The entrypoint runs it on a non-zero
 * exit only; `docker/opencode-executor/test.sh` runs the same cases in the image.
 */
const SCRIPT = join(REPO_ROOT, 'docker/opencode-executor/auth-refusal-tail.cjs');
const BOOT = (run: string, dir: string) =>
    `timestamp=2026-09-13T11:03:30.293Z level=INFO run=${run} message="creating instance" directory=${dir}`;
const ERROR = (run: string, message: string) =>
    `timestamp=2026-09-13T11:03:59.049Z level=ERROR run=${run} message=stream error providerID=x error.error="${message}"`;

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function markerFor(lines: string[]): string {
    const data = mkdtempSync(join(tmpdir(), 'auth-refusal-'));
    dirs.push(data);
    mkdirSync(join(data, 'opencode', 'log'), { recursive: true });
    writeFileSync(join(data, 'opencode', 'log', 'opencode.log'), `${lines.join('\n')}\n`);
    return execFileSync('node', [SCRIPT], {
        env: { ...process.env, WORKDIR: '/workspace', XDG_DATA_HOME: data },
        encoding: 'utf8',
    });
}

describe('the opencode auth-refusal marker', () => {
    it('prints the marker for a 401 or 403 that is the run’s last word', () => {
        expect(markerFor([BOOT('r1', '/workspace'), ERROR('r1', 'API Error 401 invalid x-api-key')])).toBe(
            'FACTORY_PROVIDER_AUTH_REFUSED: 401 API Error 401 invalid x-api-key\n'
        );
        expect(markerFor([BOOT('r1', '/workspace'), ERROR('r1', 'HTTP 403 forbidden')])).toBe(
            'FACTORY_PROVIDER_AUTH_REFUSED: 403 HTTP 403 forbidden\n'
        );
    });

    it('reads the invalid-key error type as a 401, and nothing else without a status', () => {
        expect(markerFor([BOOT('r1', '/workspace'), ERROR('r1', 'authentication_error: bad key')])).toMatch(/ 401 /);
        expect(markerFor([BOOT('r1', '/workspace'), ERROR('r1', 'ProviderAuthError')])).toBe('');
    });

    it('reads LiteLLM authentication errors as a 401, including the invalid key wording', () => {
        for (const message of [
            'AI_APICallError: Authentication Error, Key is blocked. Contact the admin.',
            'AI_APICallError: Authentication Error - Expired Key. Key expired at 2026-01-01.',
            'AI_APICallError: Authentication Error, Invalid API key provided.',
        ]) {
            expect(markerFor([BOOT('r1', '/workspace'), ERROR('r1', message)])).toBe(
                `FACTORY_PROVIDER_AUTH_REFUSED: 401 ${message}\n`
            );
        }
    });

    it('prints nothing for a budget message that carries 401 or 403 as numbers', () => {
        expect(
            markerFor([
                BOOT('r1', '/workspace'),
                ERROR('r1', 'ExceededBudget: Budget has been exceeded! Current cost: 403.5, Max budget: 401'),
            ])
        ).toBe('');
    });

    it('prints nothing for a 403 that says the model is not available for the key', () => {
        expect(
            markerFor([
                BOOT('r1', '/workspace'),
                ERROR(
                    'r1',
                    'AI_APICallError: HTTP 403 permission_error: The requested model is not available for this API key'
                ),
            ])
        ).toBe('');
    });

    it('prints nothing for a 5xx, a timeout, a recovered run, another directory or a missing log', () => {
        expect(markerFor([BOOT('r1', '/workspace'), ERROR('r1', 'APIError 502 bad gateway')])).toBe('');
        expect(markerFor([BOOT('r1', '/workspace'), ERROR('r1', 'request timed out')])).toBe('');
        expect(
            markerFor([
                BOOT('r1', '/workspace'),
                ERROR('r1', 'API Error 401'),
                'timestamp=2026-09-13T11:04:00.000Z level=INFO run=r1 message=loop step=1',
            ])
        ).toBe('');
        expect(markerFor([BOOT('r2', '/elsewhere'), ERROR('r2', 'API Error 401')])).toBe('');
    });

    it('is wired: the entrypoint runs it on a non-zero exit, and the image ships it executable', () => {
        const entrypoint = readRepoFile('docker/opencode-executor/entrypoint.sh');
        expect(entrypoint).toMatch(
            /if \[ "\$STATUS" -ne 0 \]; then\n {4}node --disable-warning=ExperimentalWarning \/usr\/local\/bin\/auth-refusal-tail\.cjs 2>\/dev\/null \|\| true\nfi\n/
        );
        const dockerfile = readRepoFile('docker/opencode-executor/Dockerfile');
        expect(dockerfile).toMatch(/COPY auth-refusal-tail\.cjs \/usr\/local\/bin\/auth-refusal-tail\.cjs/);
        expect(dockerfile).toMatch(/chmod 0755[^\n]*\/usr\/local\/bin\/auth-refusal-tail\.cjs/);
    });
});
