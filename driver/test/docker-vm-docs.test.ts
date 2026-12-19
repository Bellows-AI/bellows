import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// Read inside each test, so a missing page fails its own test instead of the whole file.
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/*
 * The docker executor on a dedicated VM: the runbook, the AGENTS.md sentence and the site
 * page state the gate bind, the single-tenant model and the lost-VM limit. Each pin is a
 * fact an operator needs before a first gated job; a docs edit that drops one fails here.
 */
describe('the docker executor on a dedicated VM', () => {
    it('the runbook binds the gate server inside the runner network only', () => {
        const runbook = read('docs/docker-vm-runbook.md');
        expect(runbook).toContain('GATE_LISTEN_HOST=0.0.0.0');
        expect(runbook).toContain('GATE_ADVERTISE_URL=http://bellows-driver');
        expect(runbook).toContain('RUNNER_NETWORK=bellows-runners');
        expect(runbook).toContain('Publish no port');
        expect(runbook).toContain('CLAUDE_EXECUTOR_IMAGE=ghcr.io/bellows-ai/claude-executor:VERSION');
    });

    it('the runbook states the single-tenant model and the lost-VM limit', () => {
        const runbook = read('docs/docker-vm-runbook.md');
        expect(runbook).toContain('One deployment per VM');
        expect(runbook).toContain('httpPutResponseHopLimit: 1');
        expect(runbook).toContain("Stated limit: a lost VM loses its attempt's unpushed work.");
    });

    it('AGENTS.md names the dedicated VM as the supported docker shape', () => {
        const agents = read('AGENTS.md');
        expect(agents).toContain('docker is for development and a dedicated single-tenant VM');
        expect(agents).not.toContain('docker is development only');
    });

    it('the site page carries the VM command and the lost-VM limit', () => {
        const page = read('site/self-host/docker-vm.mdx');
        expect(page).toContain('GATE_LISTEN_HOST=0.0.0.0');
        expect(page).toContain('RUNNER_NETWORK=bellows-runners');
        expect(page).toContain("loses that attempt's unpushed work");
        const pages = JSON.stringify(JSON.parse(read('site/docs.json')));
        expect(pages).toContain('"self-host/docker-compose","self-host/docker-vm"');
    });
});
