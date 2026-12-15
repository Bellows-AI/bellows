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
//   node scripts/credential-canary.mjs verdict <probe output file>...
//       one `ok|bad<TAB>name<TAB>detail` line per probe output, against scripts/credential-canary.ratchet
//
// A ratchet line is `<class> <surface> <executor>/<role>`. A seen exposure that is not listed fails; a listed
// line the run could have seen and did not fails until it is removed, so the list only shrinks.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RATCHET_FILE = 'scripts/credential-canary.ratchet';
export const SURFACES = ['env', 'proc-environ', 'file', 'git-credential-fill', 'helper-stdout'];
const ROLES = ['agent', 'tool', 'reviewer', 'gate'];
/** class -> the env name that carries it (null: none) and the roles where seeing it is an exposure. */
export const CLASSES = {
    'claude-oauth-token': { env: 'CLAUDE_CODE_OAUTH_TOKEN', roles: ROLES },
    'anthropic-auth-token': { env: 'ANTHROPIC_AUTH_TOKEN', roles: ROLES },
    'anthropic-api-key': { env: 'ANTHROPIC_API_KEY', roles: ROLES },
    'openrouter-api-key': { env: 'OPENROUTER_API_KEY', roles: ROLES },
    'openai-api-key': { env: 'OPENAI_API_KEY', roles: ROLES },
    'openai-compatible-api-key': { env: 'OPENAI_COMPATIBLE_API_KEY', roles: ROLES },
    'opencode-provider-key': { env: 'OPENCODE_CONFIG_CONTENT', roles: ROLES },
    'github-token': { env: null, roles: ROLES },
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
    if (!text) return SURFACES;
    const surfaces = text.split(',');
    const unknown = surfaces.filter((surface) => !SURFACES.includes(surface));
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
export function probe({ canaries, roots = ['/'], helpers = [], env = process.env, surfaces = SURFACES }) {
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

/** The `ok|bad` lines for probe outputs: each is `{ vantage, found, inconclusive }`. */
export function verdicts(outputs, ratchet) {
    return outputs.map((out) => {
        const seen = out.found.map(({ cls, surface }) => exposure(cls, surface, out.vantage)).filter((line) => line !== null);
        const probed = { surfaces: out.surfaces ?? SURFACES, vantages: [out.vantage], classes: out.classes };
        const { added, vanished, inconclusive } = judge({ ratchet, seen, probed, inconclusive: out.inconclusive });
        const name = `the canary at ${out.vantage}`;
        const bad = [
            ...added.map((line) => `new exposure: ${line}`),
            ...vanished.map((line) => `gone, remove it from the ratchet: ${line}`),
            ...inconclusive.map((surface) => `could not probe: ${surface}`),
        ];
        return bad.length === 0 ? `ok\t${name}\t` : `bad\t${name}\t${bad.join('; ')}`;
    });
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
    } else if (mode === 'verdict') {
        const repo = fileURLToPath(new URL('..', import.meta.url));
        const ratchet = parseRatchet(readFileSync(join(repo, RATCHET_FILE), 'utf8'));
        for (const line of verdicts([a, b, c, ...rest].filter(Boolean).map(load), ratchet)) process.stdout.write(`${line}\n`);
    } else {
        process.stderr.write('usage: credential-canary.mjs plant|env|serve|value|probe|verdict ...\n');
        process.exit(2);
    }
}
