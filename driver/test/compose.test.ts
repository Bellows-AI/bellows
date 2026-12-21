import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readRepoFile as read } from './fixtures/repo-files.js';

/*
 * What pins the compose driver to the working tree. The compose `driver` service
 * used to build the baked `runtime` stage of docker/driver.Dockerfile — `driver/dist` inside the
 * image — so a plain `docker compose up` or restart kept running whatever publisher code was
 * baked last, and `/fix N` PRs went out without the closing keyword the current source appends.
 * The dashboard solved the same class by running the tree from a bind mount; these assertions
 * hold the driver to the same contract, and hold `runtime` to remaining the last stage — the
 * chart and scripts/test-k8s.sh build it with no --target, so a new stage inserted after it
 * would silently become what kubernetes ships.
 */

const compose = read('docker-compose.yml');
const driverDockerfile = read('docker/driver.Dockerfile');
const dashboardDockerfile = read('docker/Dockerfile');

// The service blocks only: later services reuse names like `volumes:`, and `    postgres:` also
// matches the dashboard's depends_on entry, so the markers are line starts.
const between = (from: string, to: string): string => {
    const start = compose.indexOf(from);
    const end = compose.indexOf(to);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return compose.slice(start, end);
};
const dashboardBlock = between('\n    dashboard:', '\n    driver:');
const driverBlock = between('\n    driver:', '\n    postgres:');

describe('the compose driver service', () => {
    it('hands the driver no model credential', () => {
        expect(driverBlock).not.toContain('ANTHROPIC_API_KEY');
        expect(driverBlock).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
        expect(driverBlock).not.toContain('OPENAI_API_KEY');
    });

    it('runs the working tree, not a baked dist', () => {
        expect(driverBlock).toContain('dockerfile: docker/driver.Dockerfile');
        // NOT the default (last) stage — the same comment the dashboard's build carries.
        expect(driverBlock).toContain('target: dev');
        expect(driverBlock).toContain('npm run dev -w driver');
    });

    it('bind-mounts the working tree, with every workspace node_modules shadowed', () => {
        expect(driverBlock).toContain('- .:/app');
        // `npm install` reconciles every workspace, so each node_modules needs a shadow or the
        // install lands in the HOST tree through the bind mount — darwin binaries replaced on
        // the macOS dev host.
        const shadows: Array<[path: string, volume: string]> = [
            ['', 'driver-root-node-modules'],
            ['core/', 'driver-root-core-node-modules'],
            ['server/', 'driver-root-server-node-modules'],
            ['web/', 'driver-root-web-node-modules'],
            ['driver/', 'driver-root-driver-node-modules'],
        ];
        for (const [path, volume] of shadows) {
            expect(driverBlock).toContain(`- ${volume}:/app/${path}node_modules`);
        }
    });

    it("shadows its own volumes, not the dashboard's", () => {
        // The driver runs as root (docker socket) and the dashboard as node; root-owned files in
        // a shared volume would wedge the dashboard's next npm install on EACCES. Held in both
        // directions: the driver mounts nothing of the dashboard's, the dashboard nothing of the
        // driver's — either direction alone would let a "dedupe the volume sets" cleanup wedge
        // the stack silently.
        for (const volume of [
            'node-modules',
            'core-node-modules',
            'server-node-modules',
            'web-node-modules',
            'driver-node-modules',
        ]) {
            expect(driverBlock).not.toContain(`- ${volume}:/app/`);
        }
        expect(dashboardBlock).not.toContain('driver-root-');
        expect(dashboardBlock).toContain('- node-modules:/app/node_modules');
    });

    it('still mounts the docker socket', () => {
        // The freshness fix must not regress the one mount the driver exists for.
        expect(driverBlock).toContain('/var/run/docker.sock:/var/run/docker.sock');
    });

    it('leaves the dashboard running its own tree', () => {
        // Asserted on the dashboard's own block: a `target: dev` anywhere in the file would be
        // satisfied by the driver alone, and the dashboard losing its target is the sibling of
        // the bug this issue fixes.
        expect(dashboardBlock).toContain('target: dev');
        expect(dashboardBlock).toContain("command: sh -c 'npm install && npm run dev'");
    });
});

describe('the driver image stages', () => {
    it('has a dev stage with the docker CLI', () => {
        expect(driverDockerfile).toMatch(/^FROM deps AS dev$/m);
        // Pinned to a major, and the two stages must agree: the dev stage's client and the
        // runtime stage's are the same binary, and a split would let `docker compose up` exercise
        // a version the chart never ships. The major itself moves with the release scan — an old
        // client carries an old Go stdlib, which is 22 of the driver image's findings.
        const clients = [...driverDockerfile.matchAll(/COPY --from=mirror\.gcr\.io\/library\/docker:(\S+) /g)].map(
            (m) => m[1]
        );
        expect(clients).toHaveLength(2);
        expect(new Set(clients).size).toBe(1);
        expect(clients[0]).toMatch(/^\d+-cli$/);
    });

    it('keeps runtime as the last stage — what the chart ships', () => {
        // scripts/test-k8s.sh builds with no --target, so the LAST stage is what kubernetes
        // runs. `dev` must sit before it, runtime must still bake dist and run it, and nothing
        // may follow runtime — a stage appended after it would silently become what ships.
        const dev = driverDockerfile.indexOf('FROM deps AS dev');
        const runtime = driverDockerfile.search(
            /^FROM mirror\.gcr\.io\/library\/node:24-alpine@sha256:[0-9a-f]{64} AS runtime$/m
        );
        expect(dev).toBeGreaterThan(-1);
        expect(runtime).toBeGreaterThan(dev);
        expect(driverDockerfile.slice(runtime).match(/^FROM/gm)).toHaveLength(1);
        expect(driverDockerfile).toContain('COPY --from=build /app/driver/dist driver/dist');
        expect(driverDockerfile).toContain('CMD ["node", "driver/dist/index.js"]');
    });

    it('leaves the dashboard image alone', () => {
        expect(dashboardDockerfile).toMatch(/^FROM deps AS dev$/m);
    });
});

// The board kills a hostile checkout's stalled git read by process group (server/src/workspace/
// facts.ts); a git orphaned by that kill is reparented to PID 1, and node as PID 1 never reaps it.
// An init is PID 1 instead — and the chart's offline entry must keep it, so it overrides `args`.
describe('the dashboard runtime reaps orphaned children', () => {
    it('runs node under tini', () => {
        expect(dashboardDockerfile).toMatch(/^RUN apk add --no-cache git tini$/m);
        expect(dashboardDockerfile).toMatch(/^ENTRYPOINT \["\/sbin\/tini", "--"\]$/m);
    });

    it('keeps the entrypoint when the chart selects the offline entry', () => {
        const deployment = read('charts/factory/templates/deployment.yaml');
        expect(deployment).toContain("args: ['node', 'server/dist/offline.js']");
        expect(deployment).not.toContain("command: ['node', 'server/dist/offline.js']");
    });
});

type ComposeService = {
    image?: string;
    profiles?: string[];
    networks?: string[];
    ports?: string[];
    volumes?: string[];
    environment?: Record<string, string>;
    build?: { target?: string };
    command?: string;
    healthcheck?: { test?: string[] };
};
const services = (parse(compose) as { services: Record<string, ComposeService> }).services;
const service = (name: string): ComposeService => {
    const found = services[name];
    if (found === undefined) throw new Error(`no compose service ${name}`);
    return found;
};
const OPS_SERVICES = ['dashboard', 'driver', 'gateway', 'ops-collector', 'lgtm'];

describe('the compose ops collector', () => {
    it("mounts the chart's config and joins only the ops network", () => {
        const ops = service('ops-collector');
        expect(ops.volumes?.[0]?.startsWith('./charts/factory/files/ops-collector.yaml:')).toBe(true);
        expect(ops.networks).toEqual(['ops']);
        expect(ops).not.toHaveProperty('ports');
        expect(ops.profiles).toEqual(['observability']);
    });

    it("runs the chart's pinned collector image", () => {
        const chartTag = /collector:[\s\S]*?tag: '([^']+)'/.exec(read('charts/factory/values.yaml'))?.[1];
        expect(chartTag).toBeDefined();
        expect(service('ops-collector').image).toBe(`otel/opentelemetry-collector-contrib:${chartTag}`);
        expect(chartTag).not.toBe('latest');
    });

    it('lets the board and the driver reach the ops network and keep the default one', () => {
        for (const name of ['dashboard', 'driver', 'gateway']) {
            expect(service(name).networks, name).toEqual(['default', 'ops']);
            expect(service(name).environment?.OTEL_EXPORTER_OTLP_ENDPOINT, name).toBe(
                '$' + '{OTEL_EXPORTER_OTLP_ENDPOINT:-}'
            );
        }
    });

    it('never lets a runner join the ops network', () => {
        expect(service('driver').environment?.RUNNER_NETWORK).toMatch(/_default}$/);
        const onOps = Object.entries(services)
            .filter(([, service]) => service.networks?.includes('ops'))
            .map(([name]) => name);
        expect(onOps.sort()).toEqual([...OPS_SERVICES].sort());
    });

    it('runs a local backend under the observability profile', () => {
        const lgtm = service('lgtm');
        expect(lgtm.image).toMatch(/^grafana\/otel-lgtm:(?!latest$)\S+$/);
        expect(lgtm.profiles).toEqual(['observability']);
        expect(lgtm.ports?.every((port) => port.startsWith('127.0.0.1:'))).toBe(true);
    });
});

describe('the compose gateway service', () => {
    it('points the gateway at the board for the bellows route', () => {
        expect(service('gateway').environment?.GATEWAY_BOARD_URL).toBe('http://dashboard:8080');
    });

    it('runs the gateway from the working tree beside the dashboard, and points the driver at it', () => {
        const gateway = service('gateway');
        expect(gateway.build?.target).toBe('dev');
        expect(gateway.command).toContain('dev:gateway');
        expect(gateway.ports).toEqual(['127.0.0.1:8081:8081']);
        expect(gateway.networks).toEqual(['default', 'ops']);
        expect(gateway.environment).toMatchObject({
            PORT: '8081',
            HOST: '0.0.0.0',
            OTEL_SERVICE_NAME: 'bellows-gateway',
        });
        const dashboardVolumes = service('dashboard').volumes ?? [];
        for (const volume of dashboardVolumes.filter((v) => v.startsWith('.:/app') || v.includes('node_modules'))) {
            expect(gateway.volumes, volume).toContain(volume);
        }
        expect(gateway.healthcheck?.test?.join(' ')).toContain('/healthz');
        expect(service('driver').environment?.GATEWAY_URL).toBe(
            '$' + '{GATEWAY_URL:-http://host.docker.internal:8081}'
        );
        // A service marker inside either sliced block would give the dashboard or driver assertions the gateway's lines.
        expect(dashboardBlock).not.toContain('\n    gateway:');
        expect(driverBlock).not.toContain('\n    gateway:');
    });

    it('feeds the platform model credentials to the gateway, not the driver', () => {
        const gateway = service('gateway').environment ?? {};
        for (const name of [
            'ANTHROPIC_API_KEY',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'OPENAI_API_KEY',
            'OPENROUTER_API_KEY',
            'DEPLOYMENT_MODE',
            'CLOUD_SUBSCRIPTION_ORG_IDS',
        ]) {
            expect(gateway[name], name).toBe('$' + `{${name}:-}`);
        }
        const driver = service('driver').environment ?? {};
        for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']) {
            expect(driver[name], name).toBeUndefined();
        }
    });
});

describe('the compose gateway service GitHub App settings', () => {
    it('passes the GitHub App settings to the gateway service', () => {
        const names = Object.keys(service('gateway').environment ?? {});
        expect(names).toEqual(
            expect.arrayContaining(['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_PRIVATE_KEY_FILE'])
        );
    });
});

describe('the compose gateway service environment', () => {
    it('passes the outbound OAuth client settings to the gateway', () => {
        const services = (parse(compose) as { services: Record<string, { environment?: Record<string, string> }> })
            .services;
        const environment = services.gateway?.environment ?? {};
        for (const name of [
            'ATLASSIAN_CLIENT_ID',
            'ATLASSIAN_CLIENT_SECRET',
            'LINEAR_CLIENT_ID',
            'LINEAR_CLIENT_SECRET',
        ]) {
            expect(environment[name]).toBe(`\${${name}:-}`);
        }
    });
});

describe('the PAT demo override', () => {
    it('opens the board on its loopback publish and hands the PAT to the board and the gateway only', () => {
        const override = parse(read('docker-compose.pat.yml')) as {
            services: Record<string, { environment?: Record<string, string> }>;
        };
        expect(Object.keys(override.services).sort()).toEqual(['dashboard', 'gateway']);
        const dashboard = override.services.dashboard?.environment ?? {};
        const gateway = override.services.gateway?.environment ?? {};
        expect(dashboard).toMatchObject({
            AUTH_MODE: 'none',
            AUTH_ALLOW_PUBLIC_BIND: '1',
            GITHUB_APP_ID: '',
            GITHUB_APP_PRIVATE_KEY: '',
            GITHUB_APP_PRIVATE_KEY_FILE: '',
            GITHUB_WEBHOOK_SECRET: '',
        });
        expect(gateway).toMatchObject({
            GITHUB_APP_ID: '',
            GITHUB_APP_PRIVATE_KEY: '',
            GITHUB_APP_PRIVATE_KEY_FILE: '',
            DEPLOYMENT_MODE: '${DEPLOYMENT_MODE:-self-hosted}',
        });
        for (const environment of [dashboard, gateway]) expect(environment.GITHUB_PAT).toMatch(/^\$\{GITHUB_PAT:\?/);
        expect(dashboardBlock).toContain("- '127.0.0.1:8080:8080'");
    });
});
