/**
 * `spec-review.mjs`, the sheet an owner approves, and the hash in `spec-requirements.mjs` that binds
 * the approval to it. The skill that drafts contracts is `.claude/skills/spec-contract/SKILL.md`.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const load = async (script: string): Promise<unknown> =>
    await import(
        /* @vite-ignore */ new URL(`../../plugins/dev-toolkit/skills/spec-contract/scripts/${script}`, import.meta.url)
            .href
    );

type Contract = { review: string; approval?: string } & Record<string, unknown>;
type Command = (args: string[], print: (line: string) => void) => number;
type Checked = { contract: Contract | null; spans: object; errors: { message: string }[] };

const { approvalOf, checkContract, hashOf, readerFor, ...checker } = (await load('spec-requirements.mjs')) as {
    approvalOf: (contract: Contract) => string;
    checkContract: (text: string, read: (path: string) => string | null) => Checked;
    hashOf: (contract: Contract) => string;
    readerFor: (contractFile: string) => (path: string) => string | null;
    main: Command;
};
/** Reads what a contract of this repository cites. */
const readRepoFile = readerFor(fileURLToPath(import.meta.url));
const { sheetOf, ...reviewer } = (await load('spec-review.mjs')) as {
    sheetOf: (contract: Contract, spans: object, before?: Contract) => string;
    main: Command;
};

const pathOf = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const DRAFT = readFileSync(pathOf('./fixtures/spec-review/cleanup.yaml'), 'utf8');
const VOLUME = pathOf('../../specs/task-volume/requirements.yaml');

const parsed = (text: string) => {
    const { contract, spans, errors } = checkContract(text, readRepoFile);
    if (!contract) throw new Error(errors.map((e) => e.message).join());
    return { contract, spans };
};
const edited = (from: string, to: string, text = DRAFT) => {
    expect(text).toContain(from);
    return text.replace(from, to);
};
const sheet = (text = DRAFT, before?: Contract) => {
    const { contract, spans } = parsed(text);
    return sheetOf(contract, spans, before);
};
const run = (command: Command, args: string[]) => {
    const lines: string[] = [];
    return { code: command(args, (line) => lines.push(line)), text: lines.join('\n') };
};
const saved = (text: string) => {
    const file = join(mkdtempSync(join(tmpdir(), 'spec-review-')), 'requirements.yaml');
    writeFileSync(file, text);
    return file;
};
const approved = (text: string) =>
    edited('review: pending', `review: approved\napproval: ${hashOf(parsed(text).contract)}`, text);

const withSecondRule = edited(
    'scenarios:\n',
    `  - id: R2
    statement: The cleaner SHALL keep a busy folder.
    sources: S1
    when: { folder.use: busy }
    must: keep
scenarios:
`
);

describe('the review sheet', () => {
    it('shows an allowed, a forbidden and an undecided case of an action', () => {
        expect(sheet()).toContain(
            [
                '- **remove**, by cleaner',
                '  - allowed (D1, because of R1): folder.use = free, folder.pinned = false',
                '  - forbidden (R1): folder.use = busy or unknown. D2 says keep',
                '  - undecided (D3, U1, because of R1): folder.use = free, folder.pinned = true',
            ].join('\n')
        );
    });

    it('puts each rule beside the text it comes from and its scenarios', () => {
        const [, rules = ''] = sheet().split('## Rules and where they come from');
        expect(rules).toMatch(
            /\*\*R1\*\* The cleaner SHALL NOT.*\n {2}- as checked: .*\n {2}- S1, AGENTS\.md:\d+: "An unconfirmed read never/
        );
        expect(rules).toContain('  - as checked: when folder.use = busy or unknown: must not remove');
    });

    it.each(['task-volume', 'task-delegation'])('shows everything the approval of %s covers', (name) => {
        const { contract, spans } = parsed(readFileSync(pathOf(`../../specs/${name}/requirements.yaml`), 'utf8'));
        const { format: _format, review: _review, approval: _approval, ...content } = contract;
        const leaves = (value: unknown): string[] =>
            value !== null && typeof value === 'object'
                ? Object.entries(value).flatMap(([key, item]) => [...(/[._]/.test(key) ? [key] : []), ...leaves(item)])
                : [`${value}`.trim().replace(/\s+/g, ' ').replaceAll('<', '\\<')];
        const text = sheetOf(contract, spans).replaceAll('must not', 'must_not');
        expect(leaves(content).filter((leaf) => !text.includes(leaf))).toEqual([]);
    });

    it('lists an open case even when it is the harmless action today', () => {
        const text = sheet(edited('folder.pinned: true }\n    then: remove', 'folder.pinned: true }\n    then: keep'));
        expect(text).toContain('- D3 waits for U1: folder.use = free, folder.pinned = true. Today: keep');
    });

    it('says when a row goes against a rule', () => {
        const text = sheet(
            edited(
                '{ folder.use: [busy, unknown] }\n    then: keep',
                '{ folder.use: [busy, unknown] }\n    then: remove'
            )
        );
        expect(text).toContain('- D2 goes against R1');
        expect(text).toContain('folder.use = busy or unknown. AGAINST R1');
    });

    it('reports no clash over a case an assumption rules out', () => {
        const row = edited(
            '{ folder.use: free, folder.pinned: false }',
            '{ folder.use: [free, busy], folder.pinned: false }'
        );
        expect(sheet(row)).toContain('- D1 goes against R1');
        const never = '    statement: Only the cleaner removes folders.\n';
        const text = sheet(edited(never, `${never}    excludes: { folder.use: busy }\n`, row));
        expect(text).not.toContain('goes against');
        expect(text).not.toContain('AGAINST');
    });

    it('takes a question with one option', () => {
        const one = edited(
            'options:\n      - Remove it, as today.\n      - Keep it until it is unpinned.',
            'options: Keep it.'
        );
        expect(sheet(one)).toContain('  - option: Keep it.');
    });

    it('flags what is assumed, undecided, unread, without a scenario or without a guarantee', () => {
        const flags = (text: string) => sheet(text).split('## Cases')[0];
        expect(flags(DRAFT)).toContain('- A1 is assumed, with no source: Only the cleaner');
        expect(flags(DRAFT)).toContain('- U1 is not decided: Does a pin protect');
        expect(flags(DRAFT)).not.toContain('No guarantee speaks of');
        const unruled = edited('must_not: remove', 'must: keep');
        expect(flags(unruled)).toContain('- No guarantee speaks of remove');
        const extra = edited('events:\n', '  - id: folder.age\n    type: bool\n    meaning: Not used.\nevents:\n');
        expect(flags(extra)).toContain('- No rule reads folder.age');
        expect(flags(edited('id: R1.S1', 'id: R2.S1', withSecondRule))).toContain('- R1 has no scenario');
    });

    it('says what a revision changed, with the old text', () => {
        const before = parsed(DRAFT).contract;
        const weaker = edited(
            'when: { folder.use: [busy, unknown] }\n    must_not',
            'when: { folder.use: busy }\n    must_not'
        );
        const text = sheet(weaker, before);
        expect(text).toContain('- R1 changed');
        expect(text).toContain('  - when: {"folder.use":["busy","unknown"]} -> {"folder.use":"busy"}');
        expect(sheet(DRAFT, before)).toContain('## Changed since revision 1, which was NOT approved\n\nNothing.');
        expect(sheet(DRAFT, parsed(approved(DRAFT)).contract)).toContain('revision 1, which was approved');
        const gone = sheet(DRAFT, parsed(withSecondRule).contract);
        expect(gone).toContain('- R2 removed\n  - statement: The cleaner SHALL keep a busy folder. -> nothing');
        expect(sheet(DRAFT.replace('revision: 1', 'revision: 2'), before)).toContain(
            '- Only the revision or the order'
        );
    });
});

describe('an approval', () => {
    it('holds for the content the owner approved, whatever its comments', () => {
        const { contract } = parsed(approved(DRAFT));
        expect(approvalOf(contract)).toBe('approved');
        expect(approvalOf(parsed(`# a note\n${approved(DRAFT)}`).contract)).toBe('approved');
    });

    it('ends when an assumption changes, and the checker says so', () => {
        const text = edited('Only the cleaner removes folders', 'Anyone may remove folders', approved(DRAFT));
        expect(approvalOf(parsed(text).contract)).toBe('changed');
        const { code, text: said } = run(checker.main, [saved(text)]);
        expect(code).toBe(1);
        expect(said).toContain('cleanup-draft revision 1 is not what was approved');
        expect(run(checker.main, [saved(approved(DRAFT))]).code).toBe(0);
    });

    it('needs its hash', () => {
        expect(approvalOf(parsed(edited('review: pending', 'review: approved')).contract)).toBe('changed');
        const { errors } = checkContract(edited('review: pending', 'review: approved\napproval: yes'), readRepoFile);
        expect(errors.map((e) => e.message)).toEqual(['approval must be sha256:<64 hex>']);
        const bare = checkContract(edited('scope: One folder.', '? scope'), readRepoFile);
        expect(bare.errors.map((e) => e.message)).toEqual(['scope must be text']);
    });
});

describe('spec-review.mjs', () => {
    it('prints the shipped contract, alone and against a ref', () => {
        expect(run(reviewer.main, [VOLUME]).code).toBe(0);
        const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: pathOf('.') });
        if (head.status === 0)
            expect(run(reviewer.main, ['--since', 'HEAD', VOLUME]).text).toContain('## Changed since');
    });

    it('exits 1 for an invalid contract, 2 for no file and a ref without it', () => {
        expect(run(reviewer.main, [saved(edited('SHALL NOT', 'does not'))]).code).toBe(1);
        expect(run(reviewer.main, []).code).toBe(2);
        expect(run(reviewer.main, ['--since', 'no-such-ref', VOLUME]).code).toBe(2);
    });
});
