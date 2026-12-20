import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The shell twin of lint/no-empty-output-delete.grit: Biome does not reach `.sh`, so a scanner holds the
 * same rule (AGENTS.md: an unconfirmed read never licenses a delete, an overwrite or a negative verdict).
 * A variable assigned from `$(…)` with no `|| …` on the assignment is an unconfirmed read. Three consumers
 * of it are hits: a delete or a not-found verdict in or right after a `-z` test of it, and an overwrite
 * (a secret or object written from it, or from an inline `$(…)` / `<(…)`) before any test of it that aborts.
 * The tree is held by a ratchet: KNOWN counts may only fall.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCANNED = ['scripts/', 'driver/src/scripts/', 'docker/', 'plugins/dev-toolkit/'];
const SET_E = /^\s*set\s+-[a-z]*e/m;
const WINDOW = 3;
const LOOKAHEAD = 30;

const DELETE = /\brm\s|\sdelete\b|update-ref\s+-d|--delete\b|\bprune\b/;
const VERDICT = /not found|absent|\bgone\b|does not exist|no such/i;
const ABORT = /\b(exit|return)\s+[1-9]|\bdie\b|\bfail\b|\babort\b|\bfalse\b/;
const OVERWRITE =
    /--from-literal|--from-file|create\s+secret|\bkubectl\s[^\n]*\b(apply|patch|replace)\b|\bset_secret\b|secret\s+set/;
const INLINE_OVERWRITE = /(--from-literal|--from-file)=[^\s]*(\$\(|<\()|create\s+secret[^\n]*<\(/;

/** The window without quoted text: the word `delete` in a message is no delete. */
const unquoted = (text: string) => text.replace(/'[^']*'|"[^"]*"/g, '""');

type Hit = { line: number; kind: 'delete' | 'overwrite' | 'verdict' };

const regexEscape = (name: string) => name.replace(/[$]/g, '\\$');

/** The text of the assignment starting at `index`, to the line where its `$(` closes. */
function assignmentEnd(lines: string[], index: number): number {
    let depth = 0;
    for (let i = index; i < lines.length; i += 1) {
        for (const ch of lines[i] ?? '') {
            if (ch === '(') depth += 1;
            if (ch === ')') depth -= 1;
        }
        if (depth <= 0) return i;
    }
    return index;
}

function scanScript(source: string): Hit[] {
    const lines = source.split('\n').map((l) => (/^\s*#/.test(l) ? '' : l));
    const hits: Hit[] = [];
    lines.forEach((text, i) => {
        if (INLINE_OVERWRITE.test(text)) hits.push({ line: i + 1, kind: 'overwrite' });
        const assign = /^\s*(local\s+|export\s+|readonly\s+)?([A-Za-z_]\w*)="?(?:\$\((?!\()|`)/.exec(text);
        if (!assign) return;
        const end = assignmentEnd(lines, i);
        const closing = lines[end] ?? '';
        if (/[)`]"?\s*\|\|/.test(closing) || /[)`]"?\s*&&\s*\S/.test(closing)) return;
        // `set -e` aborts on a failed plain assignment; a `local`/`export` prefix masks the status.
        if (SET_E.test(source) && !assign[1]) return;
        const name = assign[2] as string;
        const ref = new RegExp(`"?\\$\\{?${regexEscape(name)}\\}?"?`);
        const empty = new RegExp(
            `-z\\s+"?\\$\\{?${regexEscape(name)}\\}?"?|!\\s+-n\\s+"?\\$\\{?${regexEscape(name)}\\}?"?`
        );
        for (let j = end + 1; j < Math.min(lines.length, end + 1 + LOOKAHEAD); j += 1) {
            const line = lines[j] as string;
            const window = lines.slice(j, j + 1 + WINDOW).join('\n');
            // `[ -z "$x" ] || delete` deletes only when the value is non-empty.
            if (new RegExp(`-z\\s+"?\\$\\{?${regexEscape(name)}\\}?"?\\s*\\]\\]?\\s*\\|\\|`).test(line)) continue;
            if (empty.test(line)) {
                if (DELETE.test(unquoted(window))) hits.push({ line: j + 1, kind: 'delete' });
                // An abort does not clear a verdict: reporting "not found" from an empty, unconfirmed value is the
                // false absence. Only a checked read (handled above) clears it.
                else if (VERDICT.test(window)) hits.push({ line: j + 1, kind: 'verdict' });
                else if (ABORT.test(window)) return;
                continue;
            }
            if (/^\s*\[\[?\s+-n\s/.test(line) && ref.test(line) && /\|\||&&\s*(exit|return)/.test(line)) return;
            if (ref.test(line) && OVERWRITE.test(line)) hits.push({ line: j + 1, kind: 'overwrite' });
        }
    });
    return hits;
}

/** Every `.sh` under a repository directory, as repository-relative paths. */
function shellFiles(dir: string): string[] {
    return readdirSync(`${ROOT}${dir}`, { withFileTypes: true }).flatMap((entry) => {
        if (entry.name === 'node_modules') return [];
        const path = `${dir}${entry.name}`;
        if (entry.isDirectory()) return shellFiles(`${path}/`);
        return entry.name.endsWith('.sh') ? [path] : [];
    });
}

const kinds = (source: string) => scanScript(source).map((h) => h.kind);

describe('unconfirmed reads in shell scripts', () => {
    it('flags a script that deletes on empty command output', () => {
        expect(kinds('refs=$(git ls-remote origin)\n[ -z "$refs" ] && git update-ref -d refs/x')).toEqual(['delete']);
        expect(
            kinds('out=$(kubectl get pods -o name)\nif [ -z "${out}" ]; then\n    kubectl delete job x\nfi')
        ).toEqual(['delete']);
    });

    it('flags an overwrite from an unchecked read, a process substitution included', () => {
        expect(kinds('tok=$(vault read x)\nkubectl create secret generic s --from-literal=k="$tok"')).toEqual([
            'overwrite',
        ]);
        expect(kinds('kubectl create secret generic s --from-file=k=<(vault read x)')).toEqual(['overwrite']);
        expect(kinds('kubectl create secret generic s --from-literal=k="$(vault read x)"')).toEqual(['overwrite']);
    });

    it('flags a not-found verdict on empty command output', () => {
        expect(kinds('ref=$(git ls-remote origin x)\n[ -z "$ref" ] && { echo "ref not found"; return 0; }')).toEqual([
            'verdict',
        ]);
    });

    it('flags the same consumers when the substitution is quoted or a backtick', () => {
        expect(kinds('refs="$(git ls-remote origin)"\n[ -z "$refs" ] && git update-ref -d refs/x')).toEqual(['delete']);
        expect(kinds('refs=`git ls-remote origin`\n[ -z "$refs" ] && git update-ref -d refs/x')).toEqual(['delete']);
        expect(kinds('tok="$(vault read x)"\nkubectl create secret generic s --from-literal=k="$tok"')).toEqual([
            'overwrite',
        ]);
        expect(
            kinds('local ref="$(git ls-remote origin x)"\n[ -z "$ref" ] && { echo "ref not found"; return 0; }')
        ).toEqual(['verdict']);
    });

    it('flags a not-found verdict even when it aborts, until the read itself is checked', () => {
        expect(kinds('ref=$(git ls-remote origin x)\n[ -z "$ref" ] && { echo "ref not found"; exit 1; }')).toEqual([
            'verdict',
        ]);
        expect(kinds('ref="$(git ls-remote origin x)"\n[ -z "$ref" ] && { echo "ref not found"; exit 1; }')).toEqual([
            'verdict',
        ]);
    });

    it('passes the same scripts when the read is checked', () => {
        expect(
            kinds('ref="$(git ls-remote origin x)" || exit 1\n[ -z "$ref" ] && { echo "ref not found"; exit 1; }')
        ).toEqual([]);
        expect(
            kinds('set -eu\nref=$(git ls-remote origin x)\n[ -z "$ref" ] && { echo "ref not found"; exit 1; }')
        ).toEqual([]);
        expect(
            kinds('tok="$(vault read x)" || exit 1\nkubectl create secret generic s --from-literal=k="$tok"')
        ).toEqual([]);
        expect(kinds('refs=$(git ls-remote origin) || exit 1\n[ -z "$refs" ] && git update-ref -d refs/x')).toEqual([]);
        expect(kinds('tok=$(vault read x) || exit 1\nkubectl create secret generic s --from-literal=k="$tok"')).toEqual(
            []
        );
        // A non-empty check that aborts, before the write, confirms the read.
        expect(
            kinds(
                'tok=$(vault read x)\n[ -n "$tok" ] || exit 1\nkubectl create secret generic s --from-literal=k="$tok"'
            )
        ).toEqual([]);
        expect(
            kinds('refs=$(\n    git ls-remote origin\n) || exit 1\n[ -z "$refs" ] && git update-ref -d refs/x')
        ).toEqual([]);
    });

    it('passes an empty-output test that only logs', () => {
        expect(kinds('r=$(git ls-remote o)\nif [ -z "$r" ]; then\n    bad \'the pod to delete is up\'\nfi')).toEqual(
            []
        );
        expect(kinds('j=$(cat id)\n[ -z "$j" ] || kubectl delete job "$j"')).toEqual([]);
        expect(kinds('refs=$(git ls-remote origin)\n[ -z "$refs" ] && echo none')).toEqual([]);
        // Arithmetic is no command, and a variable named like a verb is no overwrite.
        expect(kinds('patch=$((patch + 1))\n[ -z "$patch" ] && rm x')).toEqual([]);
        expect(kinds('n=$(wc -l f)\necho "$n" patch')).toEqual([]);
        expect(kinds('x=$(date)\n# [ -z "$x" ] && rm -rf /tmp/y')).toEqual([]);
        expect(kinds('x="$1"\n[ -z "$x" ] && rm -rf /tmp/y')).toEqual([]);
    });

    it('holds the tree at or below the recorded hits', () => {
        const files = SCANNED.flatMap((dir) => shellFiles(dir));
        expect(files.length).toBeGreaterThan(50);
        const found: Record<string, number> = {};
        for (const file of files) {
            const count = scanScript(readFileSync(`${ROOT}${file}`, 'utf8')).length;
            if (count > 0) found[file] = count;
        }
        // The ratchet: counts only fall. Fix the read (`|| exit 1`, a non-empty check that aborts) and lower the
        // number; never add a file or raise a count.
        const KNOWN: Record<string, number> = { 'scripts/test-k8s.sh': 1 };
        for (const [file, count] of Object.entries(found)) {
            expect(count, `${file}: ${count} unconfirmed reads, ${KNOWN[file] ?? 0} recorded`).toBeLessThanOrEqual(
                KNOWN[file] ?? 0
            );
        }
        for (const file of Object.keys(KNOWN))
            expect(found[file] ?? 0, `${file} improved: lower KNOWN`).toBe(KNOWN[file]);
    });
});
