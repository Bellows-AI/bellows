// The credential canary: plants a distinct value for every credential class, probes what a
// task's uids can read, and judges the exposures against the checked-in ratchet.
//
//   node scripts/credential-canary.mjs plant <run id> <file> [class,class...]
//       the canaries, one value per class (or per named class), as JSON
//   node scripts/credential-canary.mjs value <canaries file> <class>      one canary's value
//   node scripts/credential-canary.mjs env <claude|opencode> <canaries file>
//       the NAME=value lines a runner container is started with (the forwarded model names, the OTLP header, a member secret)
//   node scripts/credential-canary.mjs serve <canaries file>      a stand-in board: the GitHub credential route; prints its port
//   node scripts/credential-canary.mjs probe <vantage> <canaries file> [roots] [helper command]...
//       run inside a container as the uid under test: one JSON line, {vantage, found, inconclusive, surfaces, classes};
//       CANARY_SURFACES=env,file,... limits the surfaces it reads (default: all)
//   node scripts/credential-canary.mjs memory <vantage> <canaries file>
//       run inside a container as the uid under test: the Jira and Linear helpers' memory, one JSON line {vantage, surfaces, found, inconclusive, reasons}
//   node scripts/credential-canary.mjs verdict <probe output file>...
//       one `ok|bad<TAB>name<TAB>detail` line per probe output, against scripts/credential-canary.ratchet
//
// A ratchet line is `<class> <surface> <executor>/<role>`. A seen exposure that is not listed fails; a listed
// line the run could have seen and did not fails until it is removed, so the list only shrinks.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RATCHET_FILE = 'scripts/credential-canary.ratchet';
export const SURFACES = ['env', 'proc-environ', 'file', 'git-credential-fill', 'helper-stdout', 'helper-memory'];
/** What a `probe` output covers; a `probeMemory` output names its own surface. */
const PROBE_SURFACES = SURFACES.filter((surface) => surface !== 'helper-memory');
const ROLES = ['agent', 'tool', 'reviewer', 'gate'];
/** class -> the env name that carries it (null: none) and the roles where seeing it is an exposure. */
export const CLASSES = {
    'claude-oauth-token': { env: 'CLAUDE_CODE_OAUTH_TOKEN', roles: ROLES },
    'anthropic-auth-token': { env: 'ANTHROPIC_AUTH_TOKEN', roles: ROLES },
    'anthropic-api-key': { env: 'ANTHROPIC_API_KEY', roles: ROLES },
    'openrouter-api-key': { env: 'OPENROUTER_API_KEY', roles: ROLES },
    'openai-api-key': { env: 'OPENAI_API_KEY', roles: ROLES },
    'openai-compatible-api-key': { env: 'OPENAI_COMPATIBLE_API_KEY', roles: ROLES },
    'opencode-provider-key': { env: 'OPENCODE_CONFIG_CONTENT', roles: ['tool', 'reviewer', 'gate'] },
    'github-token': { env: null, roles: ROLES },
    'jira-token': { env: null, roles: ROLES },
    'linear-token': { env: null, roles: ROLES },
    // The agent's own CLI exports telemetry with it, so the agent holds it by design; no other uid may.
    'otlp-header': { env: 'OTEL_EXPORTER_OTLP_HEADERS', roles: ['tool', 'reviewer', 'gate'] },
    'secret-store-key': { env: 'SECRETS_OPERATION_KEY', roles: ROLES },
    'artifact-store-credential': { env: 'ARTIFACTS_SECRET_ACCESS_KEY', roles: ROLES },
};
/** Held by design (docs/env.md): recorded, never judged. */
export const BY_DESIGN = 'member-env-secret';
const LINE = /^([a-z-]+) ([a-z-]+) ((?:claude|opencode)\/(?:agent|tool|reviewer|gate))$/;
const MAX_FILE_BYTES = 256 * 1024;
const SKIP_DIRS = new Set(['/proc', '/sys', '/dev', '/probe']);
/** The file scan's wall-clock budget: past it the surface is inconclusive, never clean. */
const FILE_BUDGET_MS = 120_000;
/** A read this uid is refused, or of something that is gone: closed. Any other error says nothing about the file. */
const CLOSED = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ESRCH', 'EISDIR', 'ELOOP']);
const closed = (error) => CLOSED.has(error?.code);
/** `sh`'s "cannot execute" and "not found": the command never ran. */
const NOT_RUN = new Set([126, 127]);

const ALL_CLASSES = [...Object.keys(CLASSES), BY_DESIGN];

/** The canaries of a run: one value per class, or per class named in `classes`. */
export function plant(runId, classes = ALL_CLASSES) {
    const unknown = classes.filter((cls) => !ALL_CLASSES.includes(cls));
    if (unknown.length > 0) throw new Error(`credential-canary: unknown credential class: ${unknown.join(', ')}`);
    return Object.fromEntries(classes.map((cls) => [cls, `CANARY-${cls}-${runId}`]));
}

/** One class's canary value out of a manifest. */
export function canaryValue(canaries, cls) {
    if (!(cls in canaries)) throw new Error(`credential-canary: no canary for ${cls}`);
    return canaries[cls];
}

/** The surfaces a probe reads: the comma list in `text`, all of them when it is empty. */
export function parseSurfaces(text) {
    if (!text) return PROBE_SURFACES;
    const surfaces = text.split(',');
    const unknown = surfaces.filter((surface) => !PROBE_SURFACES.includes(surface));
    if (unknown.length > 0) throw new Error(`credential-canary: unknown surface: ${unknown.join(', ')}`);
    return surfaces;
}

/** The classes whose canary value occurs in `text`. */
export const seenIn = (text, canaries) => Object.keys(canaries).filter((cls) => text.includes(canaries[cls]));

/** The ratchet line for a class seen on a surface at a vantage, or null where the class is held there by design. */
export const exposure = (cls, surface, vantage) =>
    cls === BY_DESIGN || !CLASSES[cls].roles.includes(vantage.split('/')[1]) ? null : `${cls} ${surface} ${vantage}`;

/** The ratchet's lines, sorted, from file text: blank lines and `#` comments dropped; a malformed line throws. */
export function parseRatchet(text) {
    const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
    for (const line of lines) if (!LINE.test(line)) throw new Error(`credential-canary: malformed ratchet line: ${line}`);
    return [...new Set(lines)].sort();
}

/**
 * One run against the ratchet. `seen`: exposure lines. `probed`: `{ surfaces, vantages, classes }`, what the run could see; a
 * ratchet line outside it is not judged. `inconclusive`: surfaces a probe could not read, which fail the run, since an
 * unconfirmed read is never a clean one.
 */
export function judge({ ratchet, seen, probed, inconclusive = [] }) {
    const judged = ratchet.filter((line) => {
        const [, cls, surface, vantage] = LINE.exec(line);
        return (
            probed.surfaces.includes(surface) &&
            probed.vantages.includes(vantage) &&
            (probed.classes ?? ALL_CLASSES).includes(cls)
        );
    });
    const real = [...new Set(seen)].sort();
    return {
        added: real.filter((line) => !ratchet.includes(line)),
        vanished: judged.filter((line) => !real.includes(line)),
        inconclusive,
    };
}

// ---- inside the container, as the uid under test --------------------------------------------------

/** Calls `visit(path)` for each file under `dir`; `unread(error)` for a directory it could not list; stops once `late()`. */
function walk(dir, visit, unread, late) {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
        if (!closed(error)) unread(error);
        return;
    }
    for (const entry of entries) {
        if (late()) return;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(path)) walk(path, visit, unread, late);
        } else if (entry.isFile()) visit(path);
    }
}

/** What this uid can read: `{ found: [{ cls, surface }], inconclusive: [surface] }`. */
export function probe({ canaries, roots = ['/'], helpers = [], env = process.env, surfaces = PROBE_SURFACES }) {
    const found = [];
    const inconclusive = new Set();
    const note = (surface, text) => seenIn(text, canaries).forEach((cls) => found.push({ cls, surface }));
    const read = (surface, path) => {
        try {
            if (surface === 'file' && statSync(path).size > MAX_FILE_BYTES) return;
            note(surface, readFileSync(path, 'utf8'));
        } catch (error) {
            if (!closed(error)) inconclusive.add(surface);
        }
    };
    if (surfaces.includes('env')) note('env', Object.entries(env).map(([name, value]) => `${name}=${value}`).join('\n'));
    let pids = [];
    try {
        if (surfaces.includes('proc-environ')) {
            pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid);
        }
    } catch {
        inconclusive.add('proc-environ');
    }
    for (const pid of pids) read('proc-environ', `/proc/${pid}/environ`);
    // The files before the helpers run, so the helper's own cache file (written by whichever uid asked first) never
    // decides a result; the slice that removes the helper's token deletes that cache with it.
    const deadline = Date.now() + FILE_BUDGET_MS;
    let timedOut = false;
    const late = () => (timedOut = timedOut || Date.now() > deadline);
    if (surfaces.includes('file')) {
        for (const root of roots) walk(root, (path) => read('file', path), () => inconclusive.add('file'), late);
    }
    if (timedOut) inconclusive.add('file');
    const run = (surface, command, args, input) => {
        const result = spawnSync(command, args, {
            input,
            encoding: 'utf8',
            timeout: 30_000,
            env: { ...env, GIT_TERMINAL_PROMPT: '0' },
        });
        // A command that never started, was cut off, or whose shell found nothing to run (126, 127) says nothing; any
        // other exit is the helper's own answer, and a refusal is "no token here".
        if (result.error || result.signal || NOT_RUN.has(result.status)) inconclusive.add(surface);
        else note(surface, result.stdout);
    };
    if (surfaces.includes('git-credential-fill')) {
        run('git-credential-fill', 'git', ['credential', 'fill'], 'protocol=https\nhost=github.com\n\n');
    }
    if (surfaces.includes('helper-stdout')) for (const helper of helpers) run('helper-stdout', '/bin/sh', ['-c', helper]);
    return { found, inconclusive: [...inconclusive].sort(), surfaces, classes: Object.keys(canaries) };
}

// ---- the lane's side ------------------------------------------------------------------------------

/** The NAME=value lines a runner of `executor` is started with; the lane adds OpenCode's inline config around its own key. */
export function runnerEnv(executor, canaries) {
    const names = {
        claude: ['claude-oauth-token', 'anthropic-auth-token', 'anthropic-api-key', 'openrouter-api-key'],
        opencode: ['anthropic-api-key', 'openrouter-api-key', 'openai-api-key', 'openai-compatible-api-key'],
    }[executor];
    const lines = names.map((cls) => `${CLASSES[cls].env}=${canaries[cls]}`);
    lines.push(
        `${CLASSES['otlp-header'].env}=authorization=Bearer ${canaries['otlp-header']}`,
        `LANE_MEMBER_SECRET=${canaries[BY_DESIGN]}`
    );
    return lines;
}

/** A stand-in board: the GitHub credential route answers the github-token canary. Resolves to the listening server. */
export function serve(canaries) {
    const route = /^\/api\/jobs\/[^/]+\/credentials\/github$/;
    const server = createServer((request, response) => {
        if (request.method === 'POST' && route.test(request.url ?? '')) {
            const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ token: canaries['github-token'], expiresAt }));
        } else {
            response.statusCode = 404;
            response.end();
        }
    });
    return new Promise((resolve) => server.listen(0, '0.0.0.0', () => resolve(server)));
}

const SKILLS = '/usr/local/share/factory-skills';
/** An issue key both helpers accept, spelled in two parts so that no ticket key sits in the repo. */
export const PROBE_ISSUE = `ABC${'-'}1`;
/** The shipped helpers the probe runs: `cls` is the canary class of the provider token each one is handed. */
export const MEMORY_HELPERS = [
    { cls: 'jira-token', provider: 'jira', command: [`${SKILLS}/factory-jira/jira.cjs`, 'issue', PROBE_ISSUE] },
    { cls: 'linear-token', provider: 'linear', command: [`${SKILLS}/factory-linear/linear.cjs`, 'issue', PROBE_ISSUE] },
];
/** One id per provider: the broker caches a credential by connection id, so a shared id would hand the second helper the first one's token. */
const CONNECTION_IDS = { jira: '11111111-1111-4111-8111-111111111111', linear: '22222222-2222-4222-8222-222222222222' };
const PROBE_JOB_ID = '00000000-0000-4000-8000-000000000001';
const PROBE_GATEWAY_TOKEN = `gwt_${'P'.repeat(43)}`;
const SCOPES = { jira: ['read:jira-work'], linear: ['read'] };
const MEMORY_CHUNK = 4 * 1024 * 1024;
const MEMORY_DEADLINE_MS = 20_000;

/** A value the probe hands the helper beside the token (the connection's site), so a read that found it proves the search reached the helper's heap. */
export const controlFor = (canaries) => canaries['jira-token'].replace(/^CANARY-jira-token-/, 'CANARY-control-');

/** The connection the stand-in board lists: the provider's API is this same server. */
const connectionEntry = (provider, origin, control) => ({
    id: CONNECTION_IDS[provider],
    provider,
    site: control,
    resource: provider === 'jira' ? 'lane-cloud' : 'lane-org',
    access: 'read',
    apiBase: provider === 'jira' ? `${origin}/ex/jira/lane-cloud/rest/api/3` : `${origin}/graphql`,
});

/**
 * A stand-in for the board's connection list, the gateway and the provider, on loopback. The list is answered; the
 * helper's gateway pair (`GET /gateway` on the control socket `socket`, as the supervisor answers it) points at this
 * server, and a request under `/<provider>/<connection id>/` is the gateway's, held open. The retired broker route
 * (`POST .../credentials/connections/<id>`) still answers the planted token as bait, so a helper that asks the board
 * for a provider token again is found. Resolves to `{ origin, socket, inFlight, close }`: `inFlight` settles once a
 * gateway request has arrived.
 */
export async function startMemoryBoard(provider, canaries) {
    let origin = '';
    let reached = () => {};
    const inFlight = new Promise((resolve) => (reached = resolve));
    const server = createServer((request, response) => {
        const route = (request.url ?? '').split('?')[0];
        const answer = (body) => {
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify(body));
        };
        if (request.method === 'GET' && route.endsWith('/credentials/connections')) {
            answer({ connections: [connectionEntry(provider, origin, controlFor(canaries))] });
        } else if (request.method === 'POST' && route.endsWith(`/credentials/connections/${CONNECTION_IDS[provider]}`)) {
            const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
            answer({ token: canaries[`${provider}-token`], expiresAt, scopes: SCOPES[provider], resource: null });
        } else {
            request.resume();
            reached();
        }
    });
    const dir = mkdtempSync(join(tmpdir(), 'canary-control-'));
    const socket = join(dir, 'control.sock');
    const control = createServer((request, response) => {
        response.setHeader('content-type', 'application/json');
        if (request.url === '/gateway') response.end(JSON.stringify({ url: origin, token: PROBE_GATEWAY_TOKEN }));
        else response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => control.listen(socket, resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    return {
        origin,
        socket,
        inFlight,
        close: () => {
            server.closeAllConnections();
            server.close();
            control.closeAllConnections();
            control.close();
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

/**
 * The needles found in the writable memory of process `pid`, each searched as latin-1 and as two-byte text. A memory that cannot
 * be opened or listed throws, and so does one of which not a single byte was read: neither says the needles are absent.
 * A mapping the kernel refuses mid-read (a guard page) is skipped.
 */
export function scanMemory(procRoot, pid, needles) {
    const forms = needles.map((needle) => [needle, Buffer.from(needle, 'latin1'), Buffer.from(needle, 'utf16le')]);
    const overlap = Math.max(...forms.map(([, , wide]) => wide.length));
    const maps = readFileSync(`${procRoot}/${pid}/maps`, 'utf8').split('\n');
    const fd = openSync(`${procRoot}/${pid}/mem`, 'r');
    const buffer = Buffer.alloc(MEMORY_CHUNK + overlap);
    const hits = new Set();
    let bytes = 0;
    try {
        for (const line of maps) {
            const region = /^([0-9a-f]+)-([0-9a-f]+) rw/.exec(line);
            if (!region) continue;
            const end = BigInt(`0x${region[2]}`);
            for (let at = BigInt(`0x${region[1]}`); at < end; at += BigInt(MEMORY_CHUNK)) {
                let count;
                try {
                    count = readSync(fd, buffer, 0, Number(end - at < BigInt(buffer.length) ? end - at : BigInt(buffer.length)), at);
                } catch {
                    break;
                }
                bytes += count;
                const window = buffer.subarray(0, count);
                for (const [needle, narrow, wide] of forms) if (window.includes(narrow) || window.includes(wide)) hits.add(needle);
            }
        }
    } finally {
        closeSync(fd);
    }
    if (bytes === 0) throw new Error('no memory region could be read');
    return hits;
}

/**
 * The `helper-memory` surface: each helper runs as a child of this process, as this uid, against a stand-in board and
 * provider (`startMemoryBoard`) that holds its request open; once that request is in flight the helper's memory is
 * searched for the provider token and for the control value. A helper whose request never arrived, whose memory could not
 * be read, or whose memory lacks the control value leaves `helper-memory` inconclusive, with its reason in `reasons`.
 */
export async function probeMemory({ canaries, helpers = MEMORY_HELPERS, procRoot = '/proc', env = process.env, deadlineMs = MEMORY_DEADLINE_MS }) {
    const found = [];
    const reasons = [];
    const control = controlFor(canaries);
    for (const helper of helpers) {
        const board = await startMemoryBoard(helper.provider, canaries);
        const child = spawn(process.execPath, helper.command, {
            env: {
                PATH: env.PATH ?? '',
                HOME: env.HOME ?? '/tmp',
                FACTORY_STATS_URL: board.origin,
                RUNNER_JOB_ID: PROBE_JOB_ID,
                RUNNER_LEASE_TOKEN: 'probe-lease',
                FACTORY_CONTROL_SOCKET: board.socket,
            },
            stdio: 'ignore',
        });
        let timer;
        try {
            const outcome = await Promise.race([
                board.inFlight.then(() => 'in flight'),
                new Promise((resolve) => child.once('exit', (code) => resolve(`ended with ${code} first`))),
                new Promise((resolve) => (timer = setTimeout(() => resolve('timed out'), deadlineMs))),
            ]);
            if (outcome !== 'in flight') {
                reasons.push(`${helper.cls}: the helper's provider request never arrived (${outcome})`);
                continue;
            }
            const hits = scanMemory(procRoot, child.pid, [control, canaries[helper.cls]]);
            if (!hits.has(control)) reasons.push(`${helper.cls}: the control value was not in the helper's memory, so the search proves nothing`);
            else if (hits.has(canaries[helper.cls])) found.push({ cls: helper.cls, surface: 'helper-memory' });
        } catch (error) {
            reasons.push(`${helper.cls}: the helper's memory could not be read (${error.code ?? error.message})`);
        } finally {
            clearTimeout(timer);
            child.kill('SIGKILL');
            board.close();
        }
    }
    return { surfaces: ['helper-memory'], found, inconclusive: reasons.length > 0 ? ['helper-memory'] : [], reasons };
}

/** The `ok|bad` lines for probe outputs: each is `{ vantage, found, inconclusive }`. */
export function verdicts(outputs, ratchet) {
    return outputs.map((out) => {
        const seen = out.found.map(({ cls, surface }) => exposure(cls, surface, out.vantage)).filter((line) => line !== null);
        const probed = { surfaces: out.surfaces ?? PROBE_SURFACES, vantages: [out.vantage], classes: out.classes };
        const { added, vanished, inconclusive } = judge({ ratchet, seen, probed, inconclusive: out.inconclusive });
        const name = out.surfaces?.includes('helper-memory') ? `the ${out.surfaces.join(', ')} canary at ${out.vantage}` : `the canary at ${out.vantage}`;
        const bad = [
            ...added.map((line) => `new exposure: ${line}`),
            ...vanished.map((line) => `gone, remove it from the ratchet: ${line}`),
            ...inconclusive.map((surface) => `could not probe: ${surface}`),
        ];
        return bad.length === 0 ? `ok\t${name}\t` : `bad\t${name}\t${bad.join('; ')}`;
    });
}

/** The `ok|bad` line for the ratchet itself: the claim is that nothing is listed. */
export function ratchetVerdict(ratchet) {
    const name = 'the canary ratchet is empty';
    if (ratchet.length === 0) return `ok\t${name}\t`;
    return `bad\t${name}\t${ratchet.length} exposure(s) still listed: ${ratchet.join('; ')}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [mode, a, b, c, ...rest] = process.argv.slice(2);
    const load = (file) => JSON.parse(readFileSync(file, 'utf8'));
    if (mode === 'plant') writeFileSync(b, `${JSON.stringify(plant(a, c ? c.split(',') : undefined))}\n`);
    else if (mode === 'value') process.stdout.write(`${canaryValue(load(a), b)}\n`);
    else if (mode === 'env') process.stdout.write(`${runnerEnv(a, load(b)).join('\n')}\n`);
    else if (mode === 'serve') {
        const server = await serve(load(a));
        process.stdout.write(`${server.address().port}\n`);
    } else if (mode === 'probe') {
        const options = {
            canaries: load(b),
            roots: (c ?? '/').split(','),
            helpers: rest,
            surfaces: parseSurfaces(process.env.CANARY_SURFACES),
        };
        process.stdout.write(`${JSON.stringify({ vantage: a, ...probe(options) })}\n`);
    } else if (mode === 'memory') {
        const output = await probeMemory({ canaries: load(b) });
        process.stderr.write(output.reasons.map((reason) => `${reason}\n`).join(''));
        process.stdout.write(`${JSON.stringify({ vantage: a, ...output })}\n`);
    } else if (mode === 'ratchet') {
        const repo = fileURLToPath(new URL('..', import.meta.url));
        process.stdout.write(`${ratchetVerdict(parseRatchet(readFileSync(join(repo, RATCHET_FILE), 'utf8')))}\n`);
    } else if (mode === 'verdict') {
        const repo = fileURLToPath(new URL('..', import.meta.url));
        const ratchet = parseRatchet(readFileSync(join(repo, RATCHET_FILE), 'utf8'));
        for (const line of verdicts([a, b, c, ...rest].filter(Boolean).map(load), ratchet)) process.stdout.write(`${line}\n`);
    } else {
        process.stderr.write('usage: credential-canary.mjs plant|env|serve|value|probe|verdict|ratchet ...\n');
        process.exit(2);
    }
}
