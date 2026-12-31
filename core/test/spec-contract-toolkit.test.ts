/**
 * The `spec-contract` skill as the dt plugin ships it: `contract.sh` in a repository that has none of its packages, the
 * example, the format reference against the checker, and the links of the guides.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TOOLKIT = join(ROOT, 'plugins/dev-toolkit');
const SKILL = join(TOOLKIT, 'skills/spec-contract');
const CONTRACT = 'specs/report-cleanup/requirements.yaml';
const RUN_MS = 60_000;

const run = (launcher: string, cwd: string, args: string[], env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync('sh', [launcher, ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...env },
    });
    return { status, stdout, stderr };
};
/** The example, copied into a repository of its own. */
const example = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'contract example ')));
    cpSync(join(SKILL, 'example'), dir, { recursive: true });
    mkdirSync(join(dir, '.git'));
    return dir;
};
/** The skill where no enclosing node_modules has its packages, with an `npm` that counts its runs. */
const installed = (npm: string) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dt-installed-')));
    cpSync(SKILL, join(dir, 'skill'), { recursive: true });
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin/npm'), `#!/bin/sh\necho "$*" >>'${dir}/npm.log'\n${npm}\n`);
    chmodSync(join(dir, 'bin/npm'), 0o755);
    return {
        launcher: join(dir, 'skill/contract.sh'),
        env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, DT_CACHE: join(dir, 'cache') },
        installs: () => (existsSync(join(dir, 'npm.log')) ? readFileSync(join(dir, 'npm.log'), 'utf8') : ''),
        cached: () => (existsSync(join(dir, 'cache')) ? readdirSync(join(dir, 'cache')) : []),
    };
};

describe('contract.sh', () => {
    it(
        'installs the pinned packages once, elsewhere, and names itself in what it prints',
        () => {
            const { launcher, env, installs, cached } = installed(`ln -s '${ROOT}/node_modules' node_modules`);
            const repo = example();
            const first = run(launcher, repo, ['check', CONTRACT], env);
            expect(first.stderr).toContain('first run');
            expect(first.stdout).toContain('report-cleanup revision 1 is valid');
            expect(first.status).toBe(0);

            const text = readFileSync(join(repo, CONTRACT), 'utf8');
            const gap = text.replace(/ {2}- id: D4[\s\S]*?open: U1\n/, '');
            expect(gap).not.toBe(text);
            writeFileSync(join(repo, CONTRACT), gap);
            const second = run(launcher, repo, ['solve', CONTRACT], env);
            expect(second.status).toBe(1);
            expect(second.stdout).toContain('report.age=expired report.readers=unknown');
            expect(second.stdout).toContain(`replay: sh ${launcher} solve ${CONTRACT}`);
            expect(second.stderr).toBe('');
            expect(installs().trim().split('\n')).toEqual([expect.stringContaining('ci --ignore-scripts')]);
            expect(cached()).toHaveLength(1);
        },
        RUN_MS
    );

    it('exits 3 and keeps nothing when the packages cannot be installed', () => {
        const { launcher, env, cached } = installed('echo offline >&2; exit 1');
        const { status, stdout, stderr } = run(launcher, example(), ['check', CONTRACT], env);
        expect(status).toBe(3);
        expect(stdout).toBe('');
        expect(stderr).toContain('nothing was checked');
        expect(cached()).toEqual([]);
    });

    it('exits 3, never 1, when the cache cannot be written', () => {
        const { launcher, env } = installed(`ln -s '${ROOT}/node_modules' node_modules`);
        const { status, stderr } = run(launcher, example(), ['check', CONTRACT], { ...env, DT_CACHE: '/dev/null/dt' });
        expect(status).toBe(3);
        expect(stderr).toContain('nothing was checked');
    });

    it('never deletes a copy in the cache, which another run may be using', () => {
        const { launcher, env, cached } = installed(`ln -s '${ROOT}/node_modules' node_modules`);
        const repo = example();
        expect(run(launcher, repo, ['check', CONTRACT], env).status).toBe(0);
        const copy = join(env.DT_CACHE, cached()[0] ?? '');
        rmSync(join(copy, '.ready'));
        const { status, stderr } = run(launcher, repo, ['check', CONTRACT], env);
        expect(status).toBe(3);
        expect(stderr).toContain(`${copy} is damaged`);
        expect(existsSync(join(copy, 'scripts'))).toBe(true);
        expect(cached()).toHaveLength(1);
        rmSync(copy, { recursive: true });
        expect(run(launcher, repo, ['check', CONTRACT], env).status).toBe(0);
    });

    it(
        'survives first runs that start together',
        async () => {
            const { launcher, env, cached } = installed(`sleep 1; ln -s '${ROOT}/node_modules' node_modules`);
            const repo = example();
            const codes = await Promise.all(
                [1, 2, 3, 4].map(
                    () =>
                        new Promise((done) =>
                            spawn('sh', [launcher, 'check', CONTRACT], {
                                cwd: repo,
                                env: { ...process.env, ...env },
                                stdio: 'ignore',
                            }).on('close', done)
                        )
                )
            );
            expect(codes).toEqual([0, 0, 0, 0]);
            expect(cached()).toHaveLength(1);
        },
        RUN_MS
    );

    it('runs in place here, on the versions this repository tests with', () => {
        const pins = JSON.parse(readFileSync(join(SKILL, 'package.json'), 'utf8')).dependencies;
        for (const [name, version] of Object.entries(pins))
            expect(
                JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version,
                name
            ).toBe(version);
        const lock = JSON.parse(readFileSync(join(SKILL, 'package-lock.json'), 'utf8'));
        expect(lock.packages[''].dependencies).toEqual(pins);

        const cache = join(mkdtempSync(join(tmpdir(), 'dt-cache-')), 'unused');
        expect(run(join(SKILL, 'contract.sh'), example(), ['check', CONTRACT], { DT_CACHE: cache }).status).toBe(0);
        expect(existsSync(cache)).toBe(false);
    });

    it('reads sources from the repository of the contract, not from where it is run', () => {
        const repo = example();
        const { status, stdout } = run(join(SKILL, 'contract.sh'), ROOT, ['check', join(repo, CONTRACT)]);
        expect(stdout).toContain('S1 docs/reports.md:5:3');
        expect(status).toBe(0);
    });

    it('lists its commands and exits 2 on an unknown one', () => {
        for (const args of [[], ['prove', CONTRACT]]) {
            const { status, stderr } = run(join(SKILL, 'contract.sh'), ROOT, args);
            expect(status).toBe(2);
            for (const verb of ['check', 'sheet', 'solve', 'mutants', 'evidence'])
                expect(stderr).toContain(`contract.sh ${verb} `);
        }
    });
});

describe('the contract format', () => {
    it('is documented with every section and field the checker knows', () => {
        const checker = readFileSync(join(SKILL, 'scripts/spec-requirements.mjs'), 'utf8');
        const doc = readFileSync(join(SKILL, 'format.md'), 'utf8');
        const block = (name: string) =>
            checker.match(new RegExp(`const ${name} = \\{\\n([\\s\\S]*?)\\n\\};`))?.[1] ?? '';
        const header = [...block('HEADER').matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]);
        const sections = block('SECTIONS')
            .split(/^ {4}(?=\w+: \{)/m)
            .filter(Boolean);
        expect(header.length).toBeGreaterThan(5);
        expect(sections.length).toBe(9);
        for (const field of header) expect(doc).toContain(`| \`${field}\` |`);
        for (const section of sections) {
            const name = section.match(/^\w+/)?.[0];
            const row = doc.split('\n').find((line) => line.startsWith(`| \`${name}\` |`)) ?? '';
            const fields = [...(section.split('fields:')[1] ?? '').matchAll(/(\w+): '([^']*)'/g)];
            expect(fields.length, name).toBeGreaterThan(1);
            for (const [, field, kind] of fields)
                expect(row, name).toContain(`\`${field}${kind?.endsWith('?') ? '?' : ''}\``);
        }
    });

    it('has a mutant suite example that runs', () => {
        const repo = example();
        const dir = join(repo, dirname(CONTRACT));
        const launcher = join(SKILL, 'contract.sh');
        const content = run(launcher, repo, ['check', CONTRACT]).stdout.match(/sha256:[0-9a-f]{64}/)?.[0] ?? '';
        const suite = readFileSync(join(SKILL, 'format.md'), 'utf8').match(/```yaml\n([\s\S]*?)```/)?.[1] ?? '';
        writeFileSync(join(dir, 'mutants.yaml'), suite.replace('sha256:…', content));
        writeFileSync(
            join(dir, 'Model.tla'),
            [
                '---- MODULE Model ----',
                'EXTENDS Naturals',
                'CONSTANT MaxClaims',
                'VARIABLES readers, present',
                'vars == <<readers, present>>',
                '',
                'Init == readers = 0 /\\ present = TRUE',
                '',
                "Start == present /\\ readers < MaxClaims /\\ readers' = readers + 1 /\\ UNCHANGED present",
                '',
                "Stop == readers > 0 /\\ readers' = readers - 1 /\\ UNCHANGED present",
                '',
                'Sweep ==',
                '    /\\ present',
                '    /\\ readers = 0',
                "    /\\ present' = FALSE",
                '    /\\ UNCHANGED readers',
                '',
                'Next == Start \\/ Stop \\/ Sweep',
                '',
                'Spec == Init /\\ [][Next]_vars',
                '====',
                '',
            ].join('\n')
        );
        const { status, stdout } = run(launcher, repo, ['mutants', join(dir, 'mutants.yaml')]);
        expect(stdout).toContain('no_reader_check: noticed');
        expect(status).toBe(0);
    });
});

describe('the toolkit guides', () => {
    const guides = join(TOOLKIT, 'guides');
    const pages = [
        ...readdirSync(guides).map((name) => join(guides, name)),
        join(TOOLKIT, 'README.md'),
        join(SKILL, 'format.md'),
    ];
    const published = 'https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/';
    const withoutCode = (text: string) => text.replace(/^```[\s\S]*?^```/gm, '');
    const anchorsOf = (file: string) =>
        [...withoutCode(readFileSync(file, 'utf8')).matchAll(/^#+ (.*)$/gm)].map((m) =>
            (m[1] ?? '')
                .toLowerCase()
                .replace(/[^\w\- ]/g, '')
                .replaceAll(' ', '-')
        );
    const linksOf = (file: string) =>
        [...withoutCode(readFileSync(file, 'utf8')).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? '');

    it.each([...pages, join(ROOT, 'plugins/README.md')])('%s links to pages and headings that exist', (page) => {
        for (const link of linksOf(page)) {
            const local = link.startsWith(published) ? join(TOOLKIT, link.slice(published.length)) : link;
            if (/^https?:/.test(local)) continue;
            const [path = '', anchor] = local.split('#');
            const target = path === '' ? page : resolve(dirname(page), path);
            expect(existsSync(target), link).toBe(true);
            if (anchor) expect(anchorsOf(target), link).toContain(anchor);
        }
    });

    it('cover every skill, and are all listed', () => {
        const text = pages.map((page) => readFileSync(page, 'utf8')).join('\n');
        for (const skill of readdirSync(join(TOOLKIT, 'skills'))) expect(text, skill).toContain(`/dt:${skill}`);
        const index = readFileSync(join(guides, 'README.md'), 'utf8');
        const marketplace = readFileSync(join(ROOT, 'plugins/README.md'), 'utf8');
        for (const name of readdirSync(guides).filter((guide) => guide !== 'README.md')) {
            expect(index, name).toContain(`](${name})`);
            expect(marketplace, name).toContain(`${published}guides/${name}`);
        }
    });
});
