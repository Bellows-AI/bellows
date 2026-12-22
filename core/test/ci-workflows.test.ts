import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
    name?: string;
    run?: string;
    uses?: string;
    if?: string;
    with?: Record<string, string>;
    env?: Record<string, string>;
}

interface Job {
    uses?: string;
    permissions?: unknown;
    // A single dependency is written as a scalar, several as a sequence.
    needs?: string | string[];
    if?: string;
    steps?: Step[];
    env?: Record<string, string>;
    services?: Record<string, { image: string; credentials?: { username: string; password: string } }>;
    strategy?: { matrix?: { image?: { name: string; context: string; args: string }[]; arch?: string[] } };
}

interface Workflow {
    on: Record<string, { branches?: string[]; tags?: string[]; paths?: string[]; 'paths-ignore'?: string[] } | null>;
    permissions?: unknown;
    concurrency?: { group: string; 'cancel-in-progress': unknown };
    jobs: Record<string, Job>;
}

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const load = <T>(path: string) => parse(read(path)) as T;
const workflow = (path: string) => load<Workflow>(path);

const CI = '.github/workflows/ci.yml';
const RELEASE = '.github/workflows/release-image.yml';
const NIGHTLY = '.github/workflows/ui-nightly.yml';
const LANES = '.github/workflows/lanes-nightly.yml';
const MIRROR = '.github/workflows/mirror-images.yml';

// yaml parses with the 1.2 core schema, so the `on:` key stays the string 'on' rather than
// folding to the boolean true the way a 1.1 parser would.
const triggers = (doc: Workflow) => doc.on;
const needs = (job: Job) => [job.needs ?? []].flat();
// A job that reuses another workflow (`uses:`) carries no steps at all.
const runSteps = (job: Job) =>
    (job.steps ?? []).filter((step): step is Step & { run: string } => step.run !== undefined);
const runs = (job: Job) => runSteps(job).map((step) => step.run.trim());
// The image docker-compose.yml pins, and the GHCR copy of it every CI postgres service pulls.
const composePostgres = () =>
    load<{ services: Record<string, { image: string }> }>('docker-compose.yml').services.postgres!.image;
const postgresMirror = () => `ghcr.io/bellows-ai/${composePostgres().split('/').pop()}`;
// The AWS emulator the external secret-store suites run against: compose pins it, the mirror copies the pin.
const composeMoto = () =>
    load<{ services: Record<string, { image: string; profiles?: string[] }> }>('docker-compose.yml').services.moto!;
const motoMirror = () => `ghcr.io/bellows-ai/${composeMoto().image.split('/').pop()}`;
// The Vault the external secret-store suites run against, pinned and mirrored the same way.
const composeVault = () =>
    load<{ services: Record<string, { image: string; profiles?: string[] }> }>('docker-compose.yml').services.vault!;
const vaultMirror = () => `ghcr.io/bellows-ai/${composeVault().image.split('/').pop()}`;

describe('ci workflows', () => {
    it('validates every pull request to main or a project branch and every push to main', () => {
        const on = triggers(workflow(CI));
        expect(on.pull_request!.branches).toEqual(['main', 'project-*']);
        expect(on.push!.branches).toContain('main');
    });

    // `npm run release` pushes one commit touching only VERSION alongside its tag; the tag's
    // release workflow validates that exact commit, so the branch push need not run it twice.
    it('skips main-branch CI for a VERSION-only push, and nothing else', () => {
        const on = triggers(workflow(CI));
        expect(on.push!['paths-ignore']).toEqual(['VERSION']);
        expect(on.push!.paths).toBeUndefined();
        expect(on.pull_request!['paths-ignore']).toBeUndefined();
        expect(on.pull_request!.paths).toBeUndefined();
        expect('workflow_call' in on).toBe(true);
    });

    // A merge queue builds each candidate on the queue's own branch and needs the required checks to
    // report on `merge_group`; the repository setting that turns the queue on is the maintainer's.
    // e2e stays post-merge only (never on a pull request, and not in the queue either).
    // helm lint and the template assertions read the rendered chart, which vitest over the YAML text never does.
    it('renders the chart on every pull request with a checksum-pinned helm and the offline lane', () => {
        const job = workflow(CI).jobs.chart!;
        expect(job, 'ci.yml has no chart job').toBeTruthy();
        expect(job.if).toBeUndefined();
        const pins = (path: string, env: Record<string, string> | undefined) => ({
            path,
            version: env?.HELM_VERSION,
            sha: env?.HELM_SHA256,
        });
        const release = Object.values(workflow(RELEASE).jobs).find((j) => j.env?.HELM_SHA256)!;
        expect(pins(CI, job.env).version).toBe(release.env!.HELM_VERSION);
        expect(pins(CI, job.env).sha).toBe(release.env!.HELM_SHA256);
        const script = runs(job).join('\n');
        expect(script).toContain('sha256sum -c -');
        expect(runs(job)).toContain('scripts/test-k8s.sh');
        expect(script).not.toContain('--cluster');
        expect(job.steps!.some((step) => step.uses?.startsWith('azure/setup-helm'))).toBe(false);
    });

    // The heavy lanes run off the merge path, on the phases that exist today: a renamed phase fails here, not at 03:00.
    it('runs the kind lane and the docker lane nightly, on phases test-k8s.sh and test-jobs.sh define', () => {
        const doc = workflow(LANES);
        expect(Object.keys(triggers(doc)).sort()).toEqual(['schedule', 'workflow_dispatch']);
        const k8sPhases = /case "\$one" in (all\|[a-z|-]+\) ;;)/
            .exec(read('scripts/test-k8s.sh'))![1]!
            .replace(/\) ;;$/, '')
            .split('|')
            .filter((phase) => phase !== 'all' && phase !== 'bench');
        const kind = doc.jobs.kind!;
        // A cell names one phase or several that share an install; every phase runs in exactly one cell.
        const cells = (kind.strategy as { matrix: { phase: string[] } }).matrix.phase;
        expect(cells.flatMap((cell) => cell.split(',')).sort()).toEqual(k8sPhases.sort());
        // Named phases skip the offline chart checks, so the nightly run of the CI chart job covers them.
        expect(Object.keys(triggers(workflow(CI)))).toContain('schedule');
        expect(workflow(CI).jobs.chart!.if).toBeUndefined();
        expect(runs(kind).join('\n')).toContain('scripts/test-k8s.sh --cluster --phase "$PHASE"');
        expect(runs(kind).join('\n')).toContain('sha256sum -c -');
        expect(runs(kind)).toContain('sh scripts/kind-cluster.sh create ci');
        const create = kind.steps!.find((step) => step.run?.includes('kind-cluster.sh create'))!;
        expect(create.env!.LAYOUT).toMatch(/matrix\.phase == 'drain' \|\| matrix\.phase == 'replicas'\) && 'drain'/);

        const jobsPhases = /valid_phase\(\) \{\s+case "\$1" in\s+([a-z|-]+)\)/
            .exec(read('scripts/test-jobs.sh'))![1]!
            .split('|');
        const hostNetworking = ['compose-driver', 'question-round-trip'];
        for (const phase of hostNetworking) expect(jobsPhases).toContain(phase);
        const run = runs(doc.jobs.jobs!).find((r) => r.includes('npm run test:jobs'))!;
        const named = run.split(/\s+/).at(-1)!.split(',');
        expect(named).toEqual(jobsPhases.filter((phase) => !hostNetworking.includes(phase)));
        // The mcp phase's client resolves its SDK from the server package: that cell alone installs.
        const install = doc.jobs.kind!.steps!.find((s) => s.run?.trim() === 'npm ci')!;
        expect(install.if).toBe("matrix.phase == 'mcp' || matrix.phase == 'replay'");
        expect(runs(doc.jobs.kind!).indexOf('npm ci')).toBeLessThan(
            runs(doc.jobs.kind!).findIndex((r) => r.startsWith('scripts/test-k8s.sh'))
        );
        // The lane refuses to start without the runner images its real-CLI phases use, and never builds them.
        const order = runs(doc.jobs.jobs!);
        expect(order.indexOf('make runners')).toBeGreaterThan(order.indexOf('npm ci'));
        expect(order.indexOf('make runners')).toBeLessThan(order.indexOf(run));
    });

    it('uploads the lane evidence bundles and alerts through one issue on a red night, with no secret', () => {
        const doc = workflow(LANES);
        const uploads = (name: string) =>
            doc.jobs[name]!.steps!.filter((s) => s.uses?.startsWith('actions/upload-artifact@'));
        expect(uploads('kind').map((s) => s.with!.path)).toEqual(['artifacts/k8s/evidence-*']);
        expect(uploads('jobs').map((s) => s.with!.path)).toEqual(['artifacts/jobs/evidence-*']);
        const notify = doc.jobs['notify-red-nightly']!;
        expect(new Set(needs(notify))).toEqual(new Set(['kind', 'jobs']));
        expect(notify.if).toContain('failure()');
        expect(notify.permissions).toEqual({ issues: 'write' });
        const script = runs(notify).join('\n');
        for (const call of ['gh issue list', 'gh issue comment', 'gh issue create', '--title "$TITLE"']) {
            expect(script).toContain(call);
        }
        expect((notify as Job & { env: Record<string, string> }).env.GH_TOKEN).toContain('github.token');
    });

    // docs/ci.md names the one limit that keeps two phases out of the nightly docker lane.
    it('states the nightly lane limit in docs/ci.md', () => {
        const doc = read('docs/ci.md').replace(/\s+/g, ' ');
        expect(doc).toContain(
            'The nightly docker lane leaves out the compose-driver and question-round-trip phases of `scripts/test-jobs.sh`:'
        );
    });

    it('validates a merge-queue candidate with validate and test-db, never e2e', () => {
        const doc = workflow(CI);
        expect('merge_group' in triggers(doc)).toBe(true);
        expect(doc.jobs.validate!.if).toBeUndefined();
        expect(doc.jobs['test-db']!.if).toBeUndefined();
        expect(doc.jobs.e2e!.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    });

    // A red main used to be noticed by whoever looked next. One issue, found by its fixed title, takes a
    // comment per red run instead of a new issue; the only credential is github.token.
    it('opens or comments on one issue when a push to main goes red, with no secret', () => {
        const doc = workflow(CI);
        const job = doc.jobs['notify-red-main']!;
        expect(job, 'ci.yml has no notify-red-main job').toBeTruthy();
        expect(new Set(needs(job))).toEqual(new Set(['validate', 'test-db', 'chart', 'e2e']));
        expect(job.if).toContain('failure()');
        expect(job.if).toContain("github.ref == 'refs/heads/main'");
        expect(job.if).toContain("github.event_name == 'push'");
        expect(job.permissions).toEqual({ issues: 'write' });
        expect(job.steps!.some((step) => step.uses?.startsWith('actions/checkout'))).toBe(false);
        const script = runs(job).join('\n');
        expect(script).toContain('gh issue list');
        expect(script).toContain('gh issue comment');
        expect(script).toContain('gh issue create');
        expect(script).toContain('--title "$TITLE"');
        expect((job as Job & { env: Record<string, string> }).env.GH_TOKEN).toContain('github.token');
        expect(read(CI)).not.toContain('secrets.');
        // A called workflow cannot hold more than its caller grants, or the release run fails to start.
        expect(workflow(RELEASE).jobs.validate!.permissions).toEqual({
            contents: 'read',
            packages: 'read',
            issues: 'write',
        });
    });

    // The pull request gate runs the selection; every other trigger runs the full suites. A schedule only runs from the
    // default branch, so the nightly lane exists once this reaches main.
    describe('the pull request gate selects tests, the other triggers run them all', () => {
        const PULL_REQUEST = "github.event_name == 'pull_request'";
        const NOT_PULL_REQUEST = "github.event_name != 'pull_request'";
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, not a template
        const BASE = 'origin/${{ github.base_ref }}';
        const stepRunning = (job: Job, command: string) => runSteps(job).find((step) => step.run.trim() === command)!;

        it.each([
            ['validate', 'npm test', 'npm run test:changed'],
            ['test-db', 'npm run test:db', 'npm run test:changed -- --db'],
        ])('%s: runs `%s` off a pull request and `%s` on one', (name, full, selected) => {
            const job = workflow(CI).jobs[name]!;
            expect(stepRunning(job, full)?.if).toBe(NOT_PULL_REQUEST);
            const step = stepRunning(job, selected);
            expect(step?.if).toBe(PULL_REQUEST);
            expect(step.env).toEqual({ TEST_CHANGED_BASE: BASE });
        });

        it.each(['validate', 'test-db'])('%s: checks out the whole history so the merge base exists', (name) => {
            const checkout = workflow(CI).jobs[name]!.steps!.find((step) => step.uses?.startsWith('actions/checkout'))!;
            expect(checkout.with).toEqual({ 'fetch-depth': 0 });
        });

        it('runs the selection after the build it depends on', () => {
            const commands = runs(workflow(CI).jobs.validate!);
            expect(commands.indexOf('npm run build')).toBeLessThan(commands.indexOf('npm run test:changed'));
        });

        it('runs the full suites on a nightly schedule, a push to main and a merge-queue candidate', () => {
            const on = triggers(workflow(CI));
            expect(on.schedule).toEqual([{ cron: expect.any(String) }]);
            expect('merge_group' in on && 'workflow_call' in on).toBe(true);
            expect(on.push!.branches).toContain('main');
        });

        it('alerts on a red nightly run the way it does on a red main', () => {
            const job = workflow(CI).jobs['notify-red-main']!;
            expect(job.if).toContain("github.event_name == 'schedule'");
            expect(job.if).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
        });
    });

    // Path filters never reach a `workflow_call`, but `[skip ci]` on the tagged commit would skip
    // the tag's push workflow outright.
    it('still validates the release tag through the called workflow', () => {
        const doc = workflow(RELEASE);
        const push = triggers(doc).push!;
        expect(push.tags).toContain('v*');
        expect(push.paths).toBeUndefined();
        expect(push['paths-ignore']).toBeUndefined();
        expect(push.branches).toBeUndefined();
        const called = Object.entries(doc.jobs).find(([, job]) => job.uses === './.github/workflows/ci.yml');
        expect(needs(doc.jobs.build!)).toContain(called![0]);
        for (const path of [CI, RELEASE, 'scripts/release.sh']) {
            expect(read(path)).not.toMatch(/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i);
        }
    });

    it('installs dependencies from the lockfile, never loosely', () => {
        const commands = runs(workflow(CI).jobs.validate!);
        expect(commands[0]).toBe('npm ci');
        expect(commands.some((command) => /npm install/.test(command))).toBe(false);
    });

    it('runs the three validation commands', () => {
        const commands = runs(workflow(CI).jobs.validate!);
        expect(commands).toContain('npm run lint');
        expect(commands).toContain('npm run build');
        expect(commands).toContain('npm test');
        // Not redundant with the build: tsc -b also covers each package's tsconfig.test.json.
        expect(commands).toContain('npm run typecheck');
    });

    it('builds core before the suite that resolves @factory-ai/core to core/dist', () => {
        const commands = runs(workflow(CI).jobs.validate!);
        expect(commands.indexOf('npm run build')).toBeLessThan(commands.indexOf('npm test'));
    });

    // A failing job reports its step name, so an unnamed step hides the gate that broke; the
    // validation steps carry their command verbatim as the name.
    it('names every step after the command it runs', () => {
        for (const path of [CI, RELEASE, NIGHTLY, LANES]) {
            for (const job of Object.values(workflow(path).jobs)) {
                for (const step of runSteps(job)) {
                    expect(step.name, `${path}: unnamed step running: ${step.run}`).toBeTruthy();
                }
            }
        }
        for (const step of runSteps(workflow(CI).jobs.validate!)) {
            expect(step.run.trim(), `${step.name} does not run its own name`).toBe(step.name);
        }
    });

    it('runs on the node major the runtime image ships', () => {
        const imageMajor = /FROM mirror\.gcr\.io\/library\/node:(\d+)-alpine@sha256:[0-9a-f]{64} AS runtime/.exec(
            read('docker/Dockerfile')
        )?.[1];
        expect(imageMajor).toBeTruthy();
        const setups = [CI, RELEASE].flatMap((path) =>
            Object.values(workflow(path).jobs).flatMap((job) =>
                (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/setup-node@'))
            )
        );
        expect(setups.length).toBeGreaterThan(0);
        for (const step of setups) {
            expect(String(step.with!['node-version']).split('.')[0]).toBe(imageMajor);
        }
    });

    // GitHub-hosted runners share egress IPs, and Docker Hub rate-limits anonymous pulls per IP:
    // a release whose every build answers 429 cannot be cut. ECR Public's per-IP data limit refuses
    // shared runner IPs too. Google's Docker Hub cache serves the same official images with no
    // credential.
    it('pulls every base image from mirror.gcr.io, never Docker Hub or ECR Public', () => {
        const dockerfiles = [
            'docker/Dockerfile',
            'docker/driver.Dockerfile',
            'docker/claude-executor/Dockerfile',
            'docker/opencode-executor/Dockerfile',
            'docker/dev-runner/Dockerfile',
        ];
        for (const path of dockerfiles) {
            // A stage or a named build context (`--from=skills`) is a bare word; an image carries a
            // tag or a path.
            const refs = [...read(path).matchAll(/^FROM (\S+)|--from=(\S+)/gm)]
                .map((match) => match[1] ?? match[2]!)
                .filter((ref) => /[:/]/.test(ref));
            expect(refs.length, path).toBeGreaterThan(0);
            for (const ref of refs) expect(ref, path).toMatch(/^mirror\.gcr\.io\/library\//);
        }
        // The docker-container builder runs buildkit as an image of its own, Docker Hub's by default.
        // ECR Public's per-IP data limit refuses even the one buildkit pull on a shared runner IP
        // however often it is re-run, so it comes through Google's Docker Hub cache, as postgres does.
        expect(workflow(RELEASE).jobs.buildkit!.env!.BUILDKIT).toMatch(/^mirror\.gcr\.io\/moby\/buildkit:/);
    });

    // Ten build cells pulling buildkit anonymously at once trip a registry's per-IP limits, and a
    // retry on the same runner reuses the same IP. One job pulls it once into the release registry;
    // every cell boots its builder from there.
    it('pulls buildkit once per release, retrying only on toomanyrequests', () => {
        const jobs = workflow(RELEASE).jobs;
        const mirror = runs(jobs.buildkit!).join('\n');
        expect(mirror).toContain('docker buildx imagetools create -t "$REGISTRY/buildkit:');
        expect(mirror).toContain('"$BUILDKIT"');
        expect(mirror).toContain('grep -q toomanyrequests');
        expect(mirror).toContain('sleep');
        expect(needs(jobs.build!)).toContain('buildkit');
        const create = runs(jobs.build!).find((run) => run.startsWith('docker buildx create'));
        expect(create).toContain('--bootstrap');
        expect(create).toContain('--driver-opt "image=$REGISTRY/buildkit:');
        for (const run of runs(jobs.build!)) expect(run).not.toContain('public.ecr.aws');
    });

    // A job service is pulled by the runner before any step, so nothing can log in or retry first,
    // and ECR Public's per-IP data limit fails the pull on a shared runner IP however often it is
    // re-run. The postgres every service runs is copied into GHCR by its own workflow instead, read
    // from Google's Docker Hub cache because ECR Public's data limit refuses the copy as well.
    it('mirrors the compose postgres from mirror.gcr.io into GHCR, retrying only on toomanyrequests', () => {
        const mirror = workflow(MIRROR);
        expect(Object.keys(triggers(mirror)).sort()).toEqual(['schedule', 'workflow_dispatch']);
        expect(mirror.permissions).toEqual({});
        const job = mirror.jobs.postgres!;
        expect(job.permissions).toEqual({ contents: 'read', packages: 'write' });
        expect(Object.keys(mirror.jobs)).toEqual(['postgres', 'moto', 'vault', 'dind', 'pin-digests']);
        expect(job.env!.SOURCE).toBe(composePostgres());
        expect(job.env!.SOURCE).not.toContain('public.ecr.aws');
        const commands = runs(job).join('\n');
        expect(commands).toContain('docker login ghcr.io');
        expect(commands).toContain('docker buildx imagetools create -t "$REGISTRY/postgres:17" "$SOURCE"');
        expect(commands).toContain('grep -q toomanyrequests');
        // Backoff inside the retry loop, before the next copy; GHCR paths are lowercase.
        expect(commands).toMatch(/for attempt[\s\S]*sleep[\s\S]*imagetools create/);
        expect(commands).toContain("tr 'A-Z' 'a-z'");
        expect(job.steps!.every((step) => step.uses === undefined)).toBe(true);
        expect(read(MIRROR)).not.toMatch(/secrets\./);
    });

    // The base images and the chart's collector are pinned by digest (scripts/pin-digests.sh); a pin
    // nobody refreshes is a stale image, so the weekly run re-resolves them and opens a pull request.
    // Write access is on that one job: the others only push images.
    it('re-pins the base image digests weekly through a pull request, with write access on that job only', () => {
        const mirror = workflow(MIRROR);
        const job = mirror.jobs['pin-digests']!;
        expect(job.permissions).toEqual({ contents: 'write', 'pull-requests': 'write' });
        for (const [name, other] of Object.entries(mirror.jobs)) {
            if (name !== 'pin-digests')
                expect(other.permissions, name).toEqual({ contents: 'read', packages: 'write' });
        }
        const commands = runs(job).join('\n');
        expect(commands).toContain('sh scripts/pin-digests.sh');
        expect(commands).toContain('gh pr create');
        expect(read('scripts/pin-digests.sh')).toContain('imagetools inspect');
    });

    it('pins the moto emulator to an exact release, opt-in under the secrets-aws compose profile', () => {
        const moto = composeMoto();
        expect(moto.image).toMatch(/^mirror\.gcr\.io\/motoserver\/moto:\d+\.\d+\.\d+$/);
        expect(moto.profiles).toEqual(['secrets-aws']);
    });

    it('mirrors the compose moto from mirror.gcr.io into GHCR the way postgres is mirrored', () => {
        const job = workflow(MIRROR).jobs.moto!;
        expect(job.permissions).toEqual({ contents: 'read', packages: 'write' });
        expect(job.env!.SOURCE).toBe(composeMoto().image);
        const commands = runs(job).join('\n');
        expect(commands).toContain('docker login ghcr.io');
        // The tag is derived from SOURCE in the shell; split so the template-literal lint does not read it as one.
        expect(commands).toContain(
            ['docker buildx imagetools create -t "$REGISTRY/moto:$', '{SOURCE##*:}" "$SOURCE"'].join('')
        );
        expect(commands).toContain('grep -q toomanyrequests');
        expect(commands).toMatch(/for attempt[\s\S]*sleep[\s\S]*imagetools create/);
        expect(job.steps!.every((step) => step.uses === undefined)).toBe(true);
    });

    // global.imageRegistry prefixes the docker class's dockerd image like every image the chart
    // renders, so the registry must hold the exact digest the chart pins, under the chart's tag.
    it("mirrors the chart's pinned dockerd image into GHCR by digest, checked against the pin, and re-pins it weekly", () => {
        const job = workflow(MIRROR).jobs.dind!;
        expect(job.permissions).toEqual({ contents: 'read', packages: 'write' });
        const commands = runs(job).join('\n');
        expect(commands).toContain('docker login ghcr.io');
        expect(commands).toContain('$2 == "docker"');
        expect(commands).toContain('charts/factory/values.yaml');
        expect(commands).toContain(
            'docker buildx imagetools create -t "$REGISTRY/docker:$tag" "mirror.gcr.io/library/docker@$digest"'
        );
        expect(commands).toContain('test "$mirrored" = "$digest"');
        expect(commands).toContain('grep -q toomanyrequests');
        expect(commands).toMatch(/for attempt[\s\S]*sleep[\s\S]*imagetools create/);
        expect(read('scripts/pin-digests.sh')).toContain('repin_chart docker mirror.gcr.io/library/docker');
    });

    it('pins Vault to an exact release, opt-in under the secrets-vault compose profile', () => {
        const vault = composeVault();
        expect(vault.image).toMatch(/^mirror\.gcr\.io\/hashicorp\/vault:1\.20\.\d+$/);
        expect(vault.profiles).toEqual(['secrets-vault']);
    });

    it('mirrors the compose vault from mirror.gcr.io into GHCR the way postgres is mirrored', () => {
        const job = workflow(MIRROR).jobs.vault!;
        expect(job.permissions).toEqual({ contents: 'read', packages: 'write' });
        expect(job.env!.SOURCE).toBe(composeVault().image);
        const commands = runs(job).join('\n');
        expect(commands).toContain('docker login ghcr.io');
        expect(commands).toContain(
            ['docker buildx imagetools create -t "$REGISTRY/vault:$', '{SOURCE##*:}" "$SOURCE"'].join('')
        );
        expect(commands).toContain('grep -q toomanyrequests');
        expect(commands).toMatch(/for attempt[\s\S]*sleep[\s\S]*imagetools create/);
        expect(job.steps!.every((step) => step.uses === undefined)).toBe(true);
    });

    it('runs the vault secret-store suites in the db job against the GHCR vault mirror, failing when it is down', () => {
        const job = workflow(CI).jobs['test-db']!;
        const vault = job.services!.vault! as unknown as {
            image: string;
            ports: string[];
            env: Record<string, string>;
            credentials: Record<string, string>;
        };
        expect(vault.image).toBe(vaultMirror());
        expect(vault.credentials.username).toMatch(/^\$\{\{ github\.actor \}\}$/);
        expect(vault.credentials.password).toMatch(/^\$\{\{ github\.token \}\}$/);
        expect(vault.ports).toEqual(['8200:8200']);
        expect(job.env!.SECRETS_TEST_VAULT_ADDR).toBe('http://127.0.0.1:8200');
        expect(job.env!.SECRETS_TEST_VAULT_TOKEN).toBe(vault.env.VAULT_DEV_ROOT_TOKEN_ID);
        expect(String(job.env!.SECRETS_TEST_REQUIRE_VAULT)).toBe('1');
        // A throwaway dev-mode root token for a service that lives for one job, never a configured secret.
        expect(read(CI)).not.toMatch(/secrets\./);
    });

    // An unreachable provider must fail the db job, never skip the external-store suites silently.
    it('runs the external secret-store suites in the db job against the GHCR moto mirror, failing when it is down', () => {
        const job = workflow(CI).jobs['test-db']!;
        const moto = job.services!.moto! as unknown as {
            image: string;
            ports: string[];
            credentials: Record<string, string>;
        };
        expect(moto.image).toBe(motoMirror());
        expect(moto.credentials.username).toMatch(/^\$\{\{ github\.actor \}\}$/);
        expect(moto.credentials.password).toMatch(/^\$\{\{ github\.token \}\}$/);
        expect(moto.ports).toEqual(['5099:5000']);
        expect(job.env!.SECRETS_TEST_AWS_ENDPOINT).toBe('http://127.0.0.1:5099');
        expect(String(job.env!.SECRETS_TEST_REQUIRE_AWS)).toBe('1');
    });

    it.each([
        [CI, 'test-db'],
        [CI, 'e2e'],
        [NIGHTLY, 'nightly'],
    ])('%s %s pulls postgres from the GHCR mirror with the run token', (path, name) => {
        const postgres = workflow(path).jobs[name]!.services!.postgres!;
        expect(postgres.image).toBe(postgresMirror());
        // The run's own token, never a configured secret.
        expect(postgres.credentials!.username).toMatch(/^\$\{\{ github\.actor \}\}$/);
        expect(postgres.credentials!.password).toMatch(/^\$\{\{ github\.token \}\}$/);
    });

    it('pulls no job service from ECR Public', () => {
        for (const path of [CI, RELEASE, NIGHTLY, MIRROR]) {
            for (const job of Object.values(workflow(path).jobs)) {
                for (const service of Object.values(job.services ?? {})) {
                    expect(service.image, path).not.toContain('public.ecr.aws');
                }
            }
        }
    });

    // The db suite is the only coverage the SQL and the migrations have; it gates every pull
    // request, on the compose postgres, against a database name test:db accepts.
    it('runs the db suite on every pull request against a disposable postgres', () => {
        const job = workflow(CI).jobs['test-db']!;
        expect(job.if).toBeUndefined();
        const postgres = job.services!.postgres! as { image: string; env: Record<string, string> };
        expect(postgres.image).toBe(postgresMirror());
        expect(postgres.env.POSTGRES_DB).toMatch(/_test$/);
        expect(job.env!.DATABASE_URL).toBe(`postgres://factory:factory@127.0.0.1:5432/${postgres.env.POSTGRES_DB}`);
        const commands = runs(job);
        expect(commands[0]).toBe('npm ci');
        expect(commands).toContain('npm run test:db');
    });

    it('runs the browser suite only on merges to main', () => {
        const e2e = workflow(CI).jobs.e2e!;
        expect(needs(e2e)).toContain('validate');
        expect(e2e.if).toContain('refs/heads/main');
        expect(e2e.if).toContain('push');
    });

    it.each([
        ['the merge lane', workflow(CI).jobs.e2e!, 'npm run verify:ui'],
        ['the nightly lane', workflow(NIGHTLY).jobs.nightly!, 'npm run verify:ui:nightly'],
    ])('gives %s a postgres service and the two databases it names', (_, job, script) => {
        expect(job.services!.postgres!.image).toBe(postgresMirror());
        // Plain PostgreSQL since #371 dropped the extension: no TimescaleDB image anywhere.
        expect(job.services!.postgres!.image).not.toMatch(/timescale/i);
        const commands = runs(job);
        expect(commands.join('\n')).toContain('create database factory_e2e');
        expect(commands.join('\n')).toContain('create database factory_auth_e2e');
        expect(commands.join('\n')).toContain('playwright install');
        expect(commands).toContain(script);
        expect(job.steps!.some((step) => step.uses?.startsWith('actions/upload-artifact@'))).toBe(true);
    });

    // The @nightly captures never gate a merge: scheduled and on demand, nothing else.
    it('runs the nightly browser set on a schedule and on demand only', () => {
        expect(Object.keys(triggers(workflow(NIGHTLY))).sort()).toEqual(['schedule', 'workflow_dispatch']);
        expect(runs(workflow(CI).jobs.e2e!)).not.toContain('npm run verify:ui:nightly');
    });

    it('builds every image the chart renders, on a v* tag', () => {
        const doc = workflow(RELEASE);
        expect(triggers(doc).push!.tags).toContain('v*');
        const called = Object.entries(doc.jobs).find(([, job]) => job.uses === './.github/workflows/ci.yml');
        expect(called, 'the release workflow does not reuse the validation workflow').toBeTruthy();
        const build = doc.jobs.build!;
        expect(needs(build)).toContain(called![0]);
        // The four the chart names (publishing three of them leaves an install that cannot pull), and
        // the dev runner image this repository's .bellows.yaml gates run in.
        const matrix = build.strategy!.matrix!.image!;
        expect(matrix.map((entry) => entry.name).sort()).toEqual([
            'claude-executor',
            'dev-runner',
            'factory-ai',
            'factory-driver',
            'opencode-executor',
        ]);
        const byName = new Map(matrix.map((entry) => [entry.name, entry]));
        expect(byName.get('factory-ai')!.args).toContain('-f docker/Dockerfile');
        // The dashboard is the runtime stage, never the builder.
        expect(byName.get('factory-ai')!.args).toContain('--target runtime');
        expect(byName.get('factory-driver')!.args).toContain('-f docker/driver.Dockerfile');
        // The executors read a shared context; without the flag the build fails inside the image.
        for (const name of ['claude-executor', 'opencode-executor']) {
            expect(byName.get(name)!.args).toContain('--build-context skills=docker/skills');
            expect(byName.get(name)!.args).toContain('--build-context toolkit=plugins/dev-toolkit');
            expect(byName.get(name)!.args).toContain('--build-context common=docker/executor-common');
            expect(byName.get(name)!.context).toBe(`docker/${name}`);
        }
    });

    // `v1.0.0+build.1` is a legal git tag and an illegal docker tag; without normalization the
    // push dies at `docker buildx build` and the release ships nothing.
    it('folds a git tag into a tag docker accepts', () => {
        const doc = workflow(RELEASE);
        const normalize = Object.values(doc.jobs)
            .flatMap(runSteps)
            .find((step) => step.run.includes('IMAGE_TAG='));
        expect(normalize, 'the git tag reaches docker unnormalized').toBeTruthy();
        // Bound as an env value, because a ref name may contain a backtick or a $.
        expect(normalize!.env!.TAG).toMatch(/^\$\{\{ github\.ref_name \}\}$/);
        expect(normalize!.run).toMatch(/tr -c 'A-Za-z0-9_\.-'/);
        // Folding is lossy, so a digest of the original keeps two refs that fold alike apart.
        expect(normalize!.run).toMatch(/sha1sum/);
        // A docker tag is 128 characters at most; a git tag is not, so the fold truncates to
        // leave room for the digest (120 + '-' + 7).
        expect(normalize!.run).toMatch(/cut -c1-120/);
        expect(normalize!.run).toMatch(/\$\{#TAG\} -gt 128/);
        // One job folds; everything downstream reads that output, so the fold cannot be done
        // twice and differently.
        expect(normalize!.run).toContain('$GITHUB_OUTPUT');
        for (const name of ['build', 'manifest']) {
            const job = doc.jobs[name]!;
            expect(needs(job), `${name} does not read the folded tag`).toContain('tag');
            const values = (job.steps ?? []).flatMap((step) => Object.values(step.env ?? {}));
            expect(values.some((value) => /\$\{\{ needs\.tag\.outputs\.image-tag \}\}/.test(value))).toBe(true);
        }
    });

    // The bare defaults resolve to docker.io/library/* on any remote cluster, so a release that
    // does not publish is a release nobody outside a kind node can install.
    it('publishes to GHCR under the repository owner', () => {
        const doc = workflow(RELEASE);
        const commands = Object.values(doc.jobs).flatMap(runs).join('\n');
        expect(commands).toContain('docker login ghcr.io');
        // GHCR rejects a mixed-case path rather than folding it, and an org login may be mixed.
        const fold = Object.values(doc.jobs)
            .flatMap(runSteps)
            .find((step) => step.run.includes('registry=ghcr.io'))!;
        expect(fold.run).toMatch(/tr 'A-Z' 'a-z'/);
        expect(fold.env!.OWNER).toMatch(/^\$\{\{ github\.repository_owner \}\}$/);
        // Every reference pushed is built from that registry value, never a literal.
        expect(commands).not.toMatch(/-t "ghcr\.io\//);
    });

    // Every executor image runs a full npm install; under QEMU that is tens of minutes per arch.
    it('builds each architecture natively and merges the pair into one tag', () => {
        const build = workflow(RELEASE).jobs.build!;
        expect(build.strategy!.matrix!.arch).toEqual(['amd64', 'arm64']);
        const commands = runs(build).join('\n');
        // The default builder uses the `docker` driver, which cannot push at all.
        expect(commands).toContain('docker buildx create');
        expect(commands).toContain('--platform "linux/$ARCH"');
        expect(commands).toContain('--push');
        // An attestation would make each single-platform push a manifest list of its own, and the
        // merge below would then nest lists and carry unknown/unknown entries.
        expect(commands).toContain('--provenance=false');
        const merge = runs(workflow(RELEASE).jobs.manifest!).join('\n');
        expect(merge).toContain('docker buildx imagetools create');
        expect(merge).toContain('$IMAGE_TAG-amd64');
        expect(merge).toContain('$IMAGE_TAG-arm64');
    });

    // global.imageRegistry prefixes every reference the chart renders, the collector included,
    // and an absolute repository under a set prefix is refused at render — so an unmirrored
    // collector is an install that cannot come up, not a convenience.
    it('mirrors the collector image the chart pins, reading the pin from the chart', () => {
        const manifest = workflow(RELEASE).jobs.manifest!;
        const mirror = runSteps(manifest).find((step) => step.run.includes('opentelemetry-collector-contrib'));
        expect(mirror, 'the collector is never mirrored under the registry prefix').toBeTruthy();
        // Read from the chart rather than pinned here: two pins drift, one cannot.
        expect(mirror!.run).toContain('charts/factory/values.yaml');
        expect(mirror!.run).not.toMatch(/collector-contrib:[\d.]+/);
    });

    // The chart renders `repo:tag@sha256:…` under the registry prefix; a mirror copy made by tag
    // alone can hold a different manifest list than the digest names, and the node then answers
    // ImagePullBackOff. The copy reads the digest from the chart too and is made from it.
    it('mirrors the collector by the digest the chart pins', () => {
        const manifest = workflow(RELEASE).jobs.manifest!;
        const mirror = runSteps(manifest).find((step) => step.run.includes('opentelemetry-collector-contrib'))!;
        expect(mirror.run).toContain('digest:');
        expect(mirror.run).toMatch(/imagetools create -t "\$REGISTRY\/[^"]+" "[^"]*@\$[^"]+"/);
        expect(read('charts/factory/values.yaml')).toMatch(
            /repository: otel\/opentelemetry-collector-contrib\n(?: {8}#[^\n]*\n)* {8}tag: '[\d.]+'\n(?: {8}#[^\n]*\n)* {8}digest: 'sha256:[0-9a-f]{64}'/
        );
    });

    // A release nobody can resolve by version is a release only this repository can install. The
    // chart goes to the same registry as the images, under `<owner>/charts` so it does not collide
    // with the `factory-ai` image package in the same namespace.
    it('publishes the chart as an OCI artifact beside the images it names', () => {
        const chart = workflow(RELEASE).jobs.chart!;
        expect(chart, 'the chart is not published at all').toBeTruthy();
        const commands = runs(chart).join('\n');
        expect(commands).toContain('helm package charts/factory');
        expect(commands).toMatch(/helm push .* "oci:\/\/\$REGISTRY\/charts"/);
    });

    // The images must exist before anything can resolve the chart that names them: a chart
    // published first is one that installs and then lands every pod in ImagePullBackOff.
    it('publishes the chart only after the images it names are pushed', () => {
        expect(needs(workflow(RELEASE).jobs.chart!)).toContain('manifest');
    });

    // `factory.image` resolves an empty `tag` to .Chart.AppVersion, so --app-version is what makes
    // a packaged chart name its own release without any value being set. A SemVer `version` has no
    // leading `v`; the app version keeps the tag as it is spelled, because that IS the image tag.
    it('packages the chart at the release version and carries the tag as the app version', () => {
        const commands = runs(workflow(RELEASE).jobs.chart!).join('\n');
        // A regex rather than a literal: the shell expansion reads as a template placeholder to
        // noTemplateCurlyInString, and the rule is right about every case but this one.
        expect(commands).toMatch(/VERSION="\$\{IMAGE_TAG#v}"/);
        expect(commands).toContain('--version "$VERSION"');
        expect(commands).toContain('--app-version "$IMAGE_TAG"');
    });

    it('never interpolates a ref name into shell text', () => {
        for (const job of Object.values(workflow(RELEASE).jobs)) {
            for (const step of runSteps(job)) {
                expect(step.run, `${step.name} interpolates an expression into its script`).not.toMatch(/\$\{\{/);
            }
        }
    });

    // The registry is the distribution channel; a tarball beside it would be a second artifact
    // with its own tag, aging separately from the one the chart's values name.
    it('ships the release through the registry and not as a tarball', () => {
        const doc = workflow(RELEASE);
        const commands = Object.values(doc.jobs).flatMap(runs).join('\n');
        expect(commands).not.toContain('docker save');
        for (const job of Object.values(doc.jobs)) {
            for (const step of job.steps ?? []) {
                expect(step.uses ?? '', 'the release image is still uploaded as an artifact').not.toMatch(
                    /^actions\/upload-artifact@/
                );
            }
        }
    });

    // `github.token` is the installation token the run already carries. Nothing on either path is
    // a credential somebody has to mint, store and rotate.
    it('needs no configured secret on the validation or publish path', () => {
        for (const path of [CI, RELEASE, NIGHTLY, LANES]) {
            expect(read(path), `${path} reads a repository secret`).not.toMatch(/secrets\./);
        }
        expect(read(RELEASE)).toMatch(/\$\{\{ github\.token \}\}/);
    });

    it('grants each workflow only the access its job needs', () => {
        // packages: read is the postgres service's pull from the GHCR mirror.
        expect(workflow(CI).permissions, CI).toEqual({ contents: 'read', packages: 'read' });
        expect(workflow(NIGHTLY).permissions, NIGHTLY).toEqual({ contents: 'read', packages: 'read' });
        expect(workflow(LANES).permissions, LANES).toEqual({ contents: 'read' });
        // Packages for the push, security-events for the scan's SARIF, and no contents: write —
        // so a release can never move a ref.
        expect(workflow(RELEASE).permissions, RELEASE).toEqual({
            contents: 'read',
            packages: 'write',
            'security-events': 'write',
        });
        // The OIDC token mints an npm publish credential, so exactly one job may request it, and
        // that job holds nothing else of the workflow's.
        const scoped = Object.entries(workflow(RELEASE).jobs).filter(([, job]) => job.permissions !== undefined);
        // The other scoped job is the called CI: it may not exceed its caller, and its red-main alert needs issues.
        expect(Object.fromEntries(scoped.map(([name, job]) => [name, job.permissions]))).toEqual({
            validate: { contents: 'read', packages: 'read', issues: 'write' },
            npm: { contents: 'read', 'id-token': 'write' },
        });
    });

    // Trusted publishing: npmjs.com accepts this workflow's OIDC token for `@bellows-ai/bellows-cli`, so the
    // publish needs no secret, and nothing ships that did not pass the same gates as the images.
    it('publishes the CLI to npmjs after validation, at the version release.sh bumped', () => {
        const npm = workflow(RELEASE).jobs.npm!;
        expect(needs(npm)).toEqual(['validate']);
        // A release candidate (`npm run release -- --rc`) leaves VERSION behind its tag, so it
        // publishes images and the chart but never the CLI.
        expect(npm.if).toMatch(/^\$\{\{ !contains\(github\.ref_name, '-rc'\) \}\}$/);
        const setup = (npm.steps ?? []).find((step) => step.uses?.startsWith('actions/setup-node@'));
        expect(setup?.with?.['registry-url']).toBe('https://registry.npmjs.org');
        const commands = runs(npm);
        expect(commands).toContain('npm ci --ignore-scripts');
        const stamp = commands.findIndex((run) => run.includes('npm pkg set version="$VERSION" -w cli'));
        const publish = commands.indexOf('npm publish -w cli --access public');
        expect(stamp, 'the published package.json is never stamped').toBeGreaterThan(-1);
        expect(stamp).toBeLessThan(publish);
        expect(commands[stamp]).toContain('test "v$VERSION" = "$TAG"');
        const license = commands.indexOf('cp LICENSE cli/LICENSE');
        expect(license, 'the package ships without the license it declares').toBeGreaterThan(-1);
        expect(license).toBeLessThan(publish);
    });

    // What `npm publish -w cli` ships: the name and command the release promises, only the build,
    // and a repository npm's provenance check can match against this workflow's.
    it('ships cli/package.json as the public @bellows-ai/bellows-cli package', () => {
        const pkg = JSON.parse(read('cli/package.json')) as Record<string, unknown>;
        expect(pkg).toMatchObject({
            name: '@bellows-ai/bellows-cli',
            version: '0.0.0',
            bin: { bellows: 'dist/index.js' },
            // The compiled JS only: no declarations (nothing imports a CLI) and no source maps
            // (they point at src/, which does not ship).
            files: ['dist/**/*.js'],
            repository: { url: 'git+https://github.com/Bellows-AI/bellows.git', directory: 'cli' },
        });
        expect(pkg.private).toBeUndefined();
        expect(pkg.dependencies).toBeUndefined();
    });

    // The whole point of the gate: an image that fails it must not exist in the registry, so the
    // scan has to sit between the build and both the credential and the push.
    it('scans every image before it is pushed, and before the registry credential is on the runner', () => {
        const build = workflow(RELEASE).jobs.build!;
        const names = (build.steps ?? []).map((step) => step.name ?? step.uses ?? '');
        const gate = names.findIndex((name) => name.includes('--exit-code 1'));
        const push = names.findIndex((name) => name.includes('--push'));
        expect(gate, 'nothing in the build job fails on a finding').toBeGreaterThan(-1);
        expect(gate).toBeLessThan(push);
        // The builder boots from the private buildkit mirror, so a login may precede the gate —
        // but only one that is logged out again before the scanner runs.
        const logins = names.flatMap((name, index) => (name.includes('docker login') ? [index] : []));
        const logouts = names.flatMap((name, index) => (name.includes('docker logout') ? [index] : []));
        expect(logins.some((login) => login > gate && login < push)).toBe(true);
        for (const login of logins.filter((index) => index < gate)) {
            expect(logouts.some((logout) => logout > login && logout < gate)).toBe(true);
        }
        // Scanned from a tarball, so the bytes the gate reads are the bytes the push sends and
        // nothing has left the runner before the verdict.
        const commands = runs(build).join('\n');
        expect(commands).toContain('--output type=docker,dest=/tmp/image.tar');
        expect(commands).toContain('--input /tmp/image.tar');
        // The tar may not land in the workspace: for the two images whose context is `.` it would
        // be swept into the push build's context.
        expect(commands).not.toMatch(/dest=\$?\{?(PWD|GITHUB_WORKSPACE)/);
    });

    // A candidate tag runs ahead of VERSION on main (release.sh --rc); the image's /app/VERSION is
    // what /api/version reports, so the checkout is stamped with the tag before any build reads it.
    it('stamps the tag into the checkout VERSION before the first image build', () => {
        const build = workflow(RELEASE).jobs.build!;
        const steps = build.steps ?? [];
        const stamp = steps.findIndex((step) => step.name === 'stamp the tag into VERSION');
        const firstBuild = steps.findIndex((step) => (step.name ?? '').startsWith('docker buildx build'));
        expect(stamp, 'the build job never stamps VERSION').toBeGreaterThan(-1);
        expect(stamp).toBeLessThan(firstBuild);
        expect(steps[stamp]!.env!.TAG).toBe(`${'$'}{{ github.ref_name }}`);
        // A tag with build metadata (v1.0.0+build.1) still publishes; the server's VERSION_PATTERN
        // rejects `+`, so the stamp drops it rather than ship an image that cannot boot.
        const stamped = (tag: string) =>
            execFileSync('sh', ['-c', steps[stamp]!.run!.replace('>VERSION', '')], {
                env: { ...process.env, TAG: tag },
                encoding: 'utf8',
            }).trim();
        expect(stamped('v0.0.9-rc-2')).toBe('0.0.9-rc-2');
        expect(stamped('v1.0.0+build.1')).toBe('1.0.0');
        expect(stamped('v1.0.0')).toBe('1.0.0');
    });

    it('gates on secrets and on CRITICAL and HIGH, and pins the scanner', () => {
        const build = workflow(RELEASE).jobs.build!;
        const gate = runSteps(build).find((step) => step.name!.includes('--exit-code 1'))!;
        expect(gate.run).toContain('--scanners vuln,secret');
        expect(gate.run).toContain('--severity CRITICAL,HIGH');
        expect(read('.trivyignore')).toBeTruthy();
        // A scanner that moves under you turns a release into a bisect.
        expect(build.env!.TRIVY_IMAGE).toMatch(/^ghcr\.io\/aquasecurity\/trivy:\d+\.\d+\.\d+$/);
    });

    // Two narrowings, and the gate is only honest while both stay this narrow.
    it('narrows the gate by unfixed findings and by the one unpinnable binary, and no further', () => {
        const build = workflow(RELEASE).jobs.build!;
        const scans = runSteps(build).filter((step) => /trivy/i.test(step.run));
        expect(scans).toHaveLength(2);
        for (const step of scans) {
            // Blocking on a base package with no upstream patch does not produce a fixed image.
            expect(step.run, `${step.name} does not skip unfixed findings`).toContain('--ignore-unfixed');
            // Scoped to the one path Atlassian publishes as a single `latest` binary, so the same
            // CVEs still block anywhere else — gh carried several of them until 2.102.0.
            expect(step.run).toContain('--skip-files /usr/local/bin/acli');
            const skipped = [...step.run.matchAll(/--skip-files (\S+)/g)].map((match) => match[1]);
            expect(skipped, `${step.name} skips more than acli`).toEqual(['/usr/local/bin/acli']);
            // Narrowing the severity or dropping the secret scanner would hollow it out instead.
            expect(step.run).not.toMatch(/--skip-dirs|--vuln-type|--scanners vuln\b(?!,)/);
        }
        // Both passes carry the same flags, or the Security tab shows a different set from the
        // one the gate enforces.
        const flags = scans.map((step) => [...step.run.matchAll(/--[a-z-]+(?: [^\s\\]+)?/g)].map((m) => m[0]));
        const shared = flags.map((list) => list.filter((flag) => !/format|output|exit-code/.test(flag)).sort());
        expect(shared[0]).toEqual(shared[1]);
        // The skip is a stopgap with an owner, not a permanent carve-out. Read from the file
        // rather than the parsed job: the reference lives in a YAML comment, which the parser drops.
        expect(read(RELEASE), 'the acli skip names no issue that retires it').toMatch(/#\d+ tracks/);
    });

    // A gate on the SARIF pass would skip the upload on exactly the runs whose findings matter.
    it('uploads the SARIF even when the gate fails, under a category per matrix cell', () => {
        const build = workflow(RELEASE).jobs.build!;
        const sarif = runSteps(build).find((step) => step.run.includes('--format sarif'))!;
        expect(sarif.run).toContain('--exit-code 0');
        const upload = (build.steps ?? []).find((step) => step.uses?.startsWith('github/codeql-action/upload-sarif'))!;
        expect(upload, 'the scan result never reaches the Security tab').toBeTruthy();
        expect(upload.if).toBe('always()');
        // One category holds one result set: eight uploads sharing a name would leave only
        // whichever finished last.
        expect(upload.with!.category).toContain('matrix.image.name');
        expect(upload.with!.category).toContain('matrix.arch');
    });

    // Only one run sits pending per group, so a group shared across merges to main would let a
    // third push cancel the second's validation outright.
    it('supersedes pull-request runs and never queues two merges against each other', () => {
        const concurrency = workflow(CI).concurrency!;
        expect(concurrency.group).toContain('github.ref');
        expect(concurrency.group).toContain('github.run_id');
        expect(String(concurrency['cancel-in-progress'])).toContain('pull_request');
    });

    // Inside a called workflow the github context is the CALLER's, so a group built from
    // ${{ github.workflow }} would resolve to the same string in both files and the tag run would
    // queue behind itself forever. Neither group may name github.workflow, and the two must differ.
    it('does not make the called workflow wait on its own caller', () => {
        const groups = [CI, RELEASE].map((path) => workflow(path).concurrency!.group);
        for (const group of groups) expect(group).not.toContain('github.workflow');
        expect(new Set(groups).size).toBe(groups.length);
    });

    it('pins every action to a major version', () => {
        for (const path of [CI, RELEASE, NIGHTLY]) {
            for (const job of Object.values(workflow(path).jobs)) {
                for (const step of job.steps ?? []) {
                    if (step.uses) expect(step.uses, `${path}: ${step.uses} is not pinned`).toMatch(/@v\d+$/);
                }
            }
        }
        // The publish jobs hold `packages: write`, so every action on that path is GitHub-owned —
        // `actions/*` or `github/*`. The registry work and the scan are `run` steps calling a
        // CLI, which is what keeps aquasecurity/trivy-action off a job holding a token.
        for (const job of Object.values(workflow(RELEASE).jobs)) {
            for (const step of job.steps ?? []) {
                if (step.uses) {
                    expect(step.uses, `${step.uses} runs beside packages: write`).toMatch(/^(actions|github)\//);
                }
            }
        }
    });
});
