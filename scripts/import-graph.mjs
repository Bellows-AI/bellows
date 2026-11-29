#!/usr/bin/env node
// `node scripts/import-graph.mjs [--json] [--replay <n>] [--ref <ref>] [--root <dir>] [--hubs <n>]` — how
// many tests reach each source file through VALUE imports (type-only edges are stripped before a test runs),
// the files with the most dependent tests, and the area-level cycles. `--replay <n>` selects, for each of the
// last n commits on `--ref` (default `origin/main`), the tests reaching the files it changed, against today's graph.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { coreEntryOf, importEdges, relativeCandidates } from './import-edges.mjs';

export const PACKAGES = ['core', 'server', 'web', 'driver', 'cli'];
const GRAPH_FILE = /\.(ts|tsx)$/;
const SRC_FILE = new RegExp(`^(${PACKAGES.join('|')})/src/`);
const TEST_FILE = new RegExp(`^(${PACKAGES.join('|')})/(test|test-db)/.*\\.test\\.tsx?$`);
const SKIPPED_DIRS = new Set(['node_modules', 'dist']);
const DEFAULT_HUBS = 10;
const DEFAULT_REF = 'origin/main';

const packageOf = (file) => file.split('/')[0];

/** Nearest-rank percentile of an ascending list. */
export function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

const summarize = (counts) => {
    const sorted = [...counts].sort((a, b) => a - b);
    return { median: percentile(sorted, 0.5), p75: percentile(sorted, 0.75), p90: percentile(sorted, 0.9) };
};

/**
 * The value-import graph over `texts` ({ path: source }). `@factory-ai/core/<entry>` resolves to `core/src/entries/<entry>.ts`:
 * the `core/dist` coupling `scripts/test-changed.mjs` models, followed through the entry's re-exports.
 * `importers` maps a file to the files that import it by value.
 */
export function buildGraph(texts) {
    const paths = new Set(Object.keys(texts));
    const importers = new Map();
    const imports = new Map();
    for (const [file, text] of Object.entries(texts)) {
        const targets = new Set();
        for (const { specifier, typeOnly } of importEdges(file, text, { runtime: true })) {
            if (typeOnly) continue;
            const entry = coreEntryOf(specifier);
            if (entry !== undefined) {
                if (paths.has(entry)) targets.add(entry);
            } else if (specifier.startsWith('.')) {
                for (const candidate of relativeCandidates(file, specifier)) if (paths.has(candidate)) targets.add(candidate);
            }
        }
        imports.set(file, [...targets]);
        for (const target of targets) importers.set(target, [...(importers.get(target) ?? []), file]);
    }
    return { files: [...paths].sort(), imports, importers };
}

/** Every file that reaches `file` through value imports, `file` included. */
function reachers(graph, file) {
    const seen = new Set([file]);
    const queue = [file];
    while (queue.length > 0) {
        for (const parent of graph.importers.get(queue.pop()) ?? []) {
            if (!seen.has(parent)) {
                seen.add(parent);
                queue.push(parent);
            }
        }
    }
    return seen;
}

/** The test files reaching each file that is not itself a test (sources, test helpers, fixtures): `Map<file, Set<test>>`. */
function testsReaching(graph) {
    const reach = new Map();
    for (const file of graph.files) {
        if (TEST_FILE.test(file)) continue;
        reach.set(file, new Set([...reachers(graph, file)].filter((hit) => TEST_FILE.test(hit))));
    }
    return reach;
}

/** The area of a source file: its first directory under `<pkg>/src/`; a file directly in `<pkg>/src` is its own node. */
export function areaOf(file) {
    const [pkg, , dir, rest] = file.split('/');
    return rest === undefined ? file : `${pkg}/src/${dir}`;
}

/** Areas that import each other, directly or through others: each strongly connected set of two or more. */
export function areaCycles(graph) {
    const edges = new Map();
    for (const [file, targets] of graph.imports) {
        if (!SRC_FILE.test(file)) continue;
        for (const target of targets) {
            if (!SRC_FILE.test(target) || areaOf(file) === areaOf(target)) continue;
            edges.set(areaOf(file), (edges.get(areaOf(file)) ?? new Set()).add(areaOf(target)));
        }
    }
    // Tarjan's strongly connected components.
    const index = new Map();
    const low = new Map();
    const onStack = new Set();
    const stack = [];
    const cycles = [];
    const connect = (area) => {
        index.set(area, index.size);
        low.set(area, index.get(area));
        stack.push(area);
        onStack.add(area);
        for (const next of edges.get(area) ?? []) {
            if (!index.has(next)) {
                connect(next);
                low.set(area, Math.min(low.get(area), low.get(next)));
            } else if (onStack.has(next)) low.set(area, Math.min(low.get(area), index.get(next)));
        }
        if (low.get(area) === index.get(area)) {
            const members = [];
            let member;
            do {
                member = stack.pop();
                onStack.delete(member);
                members.push(member);
            } while (member !== area);
            if (members.length > 1) cycles.push(members.sort());
        }
    };
    for (const area of [...edges.keys()].sort()) if (!index.has(area)) connect(area);
    return cycles.sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * Selected tests per commit: `commits` is `[{ sha, files }]`. A changed test selects itself, a changed
 * source or test helper the tests reaching it; a path outside the graph selects nothing.
 */
export function replayStats(graph, commits) {
    const reach = testsReaching(graph);
    const tests = new Set(graph.files.filter((file) => TEST_FILE.test(file)));
    const totalTests = tests.size;
    const counts = commits.map(({ files }) => {
        const selected = new Set();
        for (const file of files) {
            if (tests.has(file)) selected.add(file);
            for (const test of reach.get(file) ?? []) selected.add(test);
        }
        return selected.size;
    });
    const over = counts.filter((count) => count * 2 > totalTests).length;
    return {
        commits: commits.length,
        totalTests,
        ...summarize(counts),
        shareOverHalf: commits.length === 0 ? 0 : over / commits.length,
    };
}

/** The report as data: per-package reach, the top `hubs`, the area cycles, and the replay when given. */
export function analyze(texts, { hubs = DEFAULT_HUBS, commits } = {}) {
    const graph = buildGraph(texts);
    const reach = new Map([...testsReaching(graph)].filter(([file]) => SRC_FILE.test(file)));
    const packages = {};
    for (const pkg of PACKAGES) {
        const counts = [...reach].filter(([file]) => packageOf(file) === pkg).map(([, tests]) => tests.size);
        if (counts.length > 0) packages[pkg] = { sources: counts.length, ...summarize(counts) };
    }
    const top = [...reach]
        .map(([file, tests]) => ({ file, tests: tests.size }))
        .sort((a, b) => b.tests - a.tests || a.file.localeCompare(b.file))
        .slice(0, hubs);
    return {
        tests: graph.files.filter((file) => TEST_FILE.test(file)).length,
        packages,
        hubs: top,
        cycles: areaCycles(graph),
        ...(commits === undefined ? {} : { replay: replayStats(graph, commits) }),
    };
}

const git = (exec, args) => exec('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean);

/**
 * The last `n` first-parent commits of `ref` with the files each changed. A failing git call throws: a commit
 * whose diff could not be read is never counted as having changed no files.
 */
export function recentCommits(n, ref = DEFAULT_REF, exec = execFileSync) {
    return git(exec, ['log', '--first-parent', `-n${n}`, '--format=%H', ref]).map((sha) => ({
        sha,
        files: git(exec, ['diff', '--no-renames', '--name-only', `${sha}^`, sha]),
    }));
}

/** Source and test files of the five packages: tracked files of the repo at `root`, or a walk of a bare tree. */
function listFiles(root, exec = execFileSync) {
    let tracked;
    try {
        tracked = exec('git', ['-C', root, 'ls-files', '*.ts', '*.tsx'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
            .split('\n')
            .filter(Boolean);
    } catch (error) {
        if (error?.status !== 128) throw error; // 128: not a git repository
    }
    if (tracked !== undefined) return tracked;
    return readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && GRAPH_FILE.test(entry.name))
        .map((entry) => `${entry.parentPath}/${entry.name}`.slice(root.length + 1))
        .filter((file) => !file.split('/').some((part) => SKIPPED_DIRS.has(part)));
}

/** `{ path: source }` for the graph files under `root`. ENOENT/ENOTDIR means deleted in the tree; anything else throws. */
export function readTexts(root, exec = execFileSync) {
    const entries = listFiles(root, exec)
        .filter((file) => PACKAGES.includes(packageOf(file)) && GRAPH_FILE.test(file))
        .map((file) => {
            try {
                return [file, readFileSync(`${root}/${file}`, 'utf8')];
            } catch (error) {
                if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [file, ''];
                throw error;
            }
        });
    return Object.fromEntries(entries);
}

const pct = (share) => `${(share * 100).toFixed(1)}%`;

/** The report as text. */
export function format(report) {
    const lines = [`tests: ${report.tests}`, '', 'tests reaching a source file (per package):'];
    for (const [pkg, s] of Object.entries(report.packages)) {
        lines.push(`  ${pkg.padEnd(7)} ${String(s.sources).padStart(5)} files  median ${s.median}  p75 ${s.p75}  p90 ${s.p90}`);
    }
    lines.push('', 'top hubs (dependent tests):');
    for (const hub of report.hubs) lines.push(`  ${String(hub.tests).padStart(5)}  ${hub.file}`);
    lines.push('', 'area cycles:');
    if (report.cycles.length === 0) lines.push('  none');
    for (const cycle of report.cycles) lines.push(`  ${cycle.join(' <-> ')}`);
    if (report.replay) {
        const r = report.replay;
        lines.push(
            '',
            `replay over ${r.commits} commits (selected tests of ${r.totalTests}):`,
            `  median ${r.median}  p75 ${r.p75}  p90 ${r.p90}  more than half: ${pct(r.shareOverHalf)}`
        );
    }
    return `${lines.join('\n')}\n`;
}

const USAGE = 'usage: import-graph.mjs [--json] [--replay <n>] [--ref <ref>] [--root <dir>] [--hubs <n>]';

function main(argv) {
    const flags = { json: false, replay: undefined, ref: DEFAULT_REF, root: '.', hubs: DEFAULT_HUBS };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--json') flags.json = true;
        else if (['--replay', '--ref', '--root', '--hubs'].includes(arg) && argv[i + 1] !== undefined) {
            flags[arg.slice(2)] = argv[++i];
        } else {
            console.error(USAGE);
            return 2;
        }
    }
    const count = (value) => (value === undefined ? undefined : Number(value));
    const replay = count(flags.replay);
    const hubs = count(flags.hubs);
    if ([replay, hubs].some((n) => n !== undefined && !(Number.isInteger(n) && n > 0))) {
        console.error(USAGE);
        return 2;
    }
    const commits = replay === undefined ? undefined : recentCommits(replay, flags.ref);
    const report = analyze(readTexts(flags.root), { hubs, commits });
    process.stdout.write(flags.json ? `${JSON.stringify(report, null, 2)}\n` : format(report));
    return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    process.exitCode = main(process.argv.slice(2));
}
