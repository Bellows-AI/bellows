#!/usr/bin/env node
// Lint a plan-issue spec (v1) so a literal executor can follow it without deciding anything.
//
//   node lint-spec.mjs <spec.md> <repo-root>
//
// Prints one `ERROR line N: …` / `WARN line N: …` per finding, then a summary line.
// Exit: 0 clean (warnings allowed), 1 errors found, 2 usage.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const MARKER = '<!-- plan-issue spec v1 -->';
const SECTIONS = [
    'Why',
    'What Changes',
    'Out of Scope',
    'Impact',
    'Context',
    'Requirements',
    'Decisions',
    'Hazards',
    'Tasks',
    'Verification',
    'Guardrails',
];
const STRICT = new Set(['Requirements', 'Decisions', 'Hazards', 'Tasks', 'Verification', 'Guardrails']);
const VAGUE = [
    /\bTBD\b/,
    /\bTODO\b/,
    /\betc\./i,
    /\be\.g\./i,
    /\bas needed\b/i,
    /\bif needed\b/i,
    /\bas necessary\b/i,
    /\bappropriate(ly)?\b/i,
    /\bproperly\b/i,
    /\bgracefully\b/i,
    /\breasonable\b/i,
    /\bsomething like\b/i,
    /\bor similar\b/i,
    /\bsimilar to\b/i,
    /\band so on\b/i,
    /\bmaybe\b/i,
    /\bprobably\b/i,
    /\bconsider\b/i,
    /\bmight\b/i,
    /\bcould\b/i,
    /\bideally\b/i,
    /\bwhere possible\b/i,
    /\bif possible\b/i,
];
const HOST_ALLOW = /^(github\.com|api\.github\.com|linear\.app|example\.(com|org|net)|localhost)$/i;
const PATHISH = /^[\w.@-]+(\/[\w.@[\]-]+)+\.[A-Za-z0-9]+(:\d+(-\d+)?)?$/;

const [specPath, root] = process.argv.slice(2);
if (!specPath || !root || !existsSync(specPath) || !existsSync(root)) {
    console.error('usage: lint-spec.mjs <spec.md> <repo-root>');
    process.exit(2);
}
const text = readFileSync(specPath, 'utf8');
const lines = text.split('\n');
const findings = [];
const err = (n, m) => findings.push(`ERROR line ${n}: ${m}`);
const warn = (n, m) => findings.push(`WARN line ${n}: ${m}`);
const unverified = [];

// Mark fenced lines so headings, vague words and placeholders inside code are ignored.
const inCode = [];
let fence = null;
for (const l of lines) {
    const m = l.trim().match(/^(`{3,}|~{3,})/);
    if (fence) {
        inCode.push(true);
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
    } else if (m) {
        fence = m[1];
        inCode.push(true);
    } else inCode.push(false);
}
const stripInline = (l) => l.replace(/`[^`]*`/g, '``');
const backticked = (l) => [...l.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

// Marker.
const firstIdx = lines.findIndex((l) => l.trim() !== '');
if (firstIdx < 0 || lines[firstIdx].trim() !== MARKER) err(firstIdx + 1, `first line must be exactly ${MARKER}`);

// H2 sections: exact set, exact order.
const heads = [];
lines.forEach((l, i) => {
    if (!inCode[i] && /^## /.test(l)) heads.push({ name: l.slice(3).trim(), i });
});
const names = heads.map((h) => h.name);
for (const h of heads) if (!SECTIONS.includes(h.name)) err(h.i + 1, `unknown section "## ${h.name}"`);
for (const s of SECTIONS) {
    const c = names.filter((n) => n === s).length;
    if (c === 0) err(1, `missing section "## ${s}"`);
    if (c > 1) err(1, `section "## ${s}" appears ${c} times`);
}
const known = names.filter((n) => SECTIONS.includes(n));
if (known.join('|') !== SECTIONS.filter((s) => known.includes(s)).join('|'))
    err(1, `sections out of order; expected: ${SECTIONS.join(', ')}`);
const range = {};
heads.forEach((h, k) => {
    range[h.name] = [h.i + 1, k + 1 < heads.length ? heads[k + 1].i : lines.length];
});
const sectionOf = (i) => heads.filter((h) => h.i <= i).at(-1)?.name;
const body = (name) => {
    const r = range[name];
    if (!r) return [];
    const out = [];
    for (let i = r[0]; i < r[1]; i++) out.push({ l: lines[i], i, code: inCode[i] });
    return out;
};

// Requirements and scenarios.
const scenarioIds = new Map();
{
    let req = null;
    let scen = null;
    const reqs = [];
    const close = () => {
        if (scen) {
            if (!scen.when) err(scen.i + 1, `${scen.id}: missing "- **WHEN**" line`);
            if (!scen.then) err(scen.i + 1, `${scen.id}: missing "- **THEN**" line`);
            if (!scen.test) err(scen.i + 1, `${scen.id}: missing "- **Test**: \`path\` › \`'name'\`" line`);
        }
        scen = null;
    };
    for (const { l, i, code } of body('Requirements')) {
        if (code) continue;
        if (/^### /.test(l)) {
            close();
            const m = l.match(/^### Requirement: (R\d+) — \S/);
            if (!m) err(i + 1, 'heading must be "### Requirement: R<n> — <name>"');
            req = { id: m ? m[1] : '?', i, shall: false, scenarios: 0 };
            reqs.push(req);
        } else if (/^#### /.test(l)) {
            close();
            const m = l.match(/^#### Scenario: (R\d+)\.(S\d+) — \S/);
            if (!m) {
                err(i + 1, 'heading must be "#### Scenario: R<n>.S<m> — <name>"');
                continue;
            }
            const id = `${m[1]}.${m[2]}`;
            if (!req || req.id !== m[1]) err(i + 1, `${id} sits outside requirement ${m[1]}`);
            if (scenarioIds.has(id)) err(i + 1, `duplicate scenario id ${id}`);
            scenarioIds.set(id, i);
            if (req) req.scenarios++;
            scen = { id, i };
        } else if (scen) {
            if (/^- \*\*WHEN\*\*/.test(l)) scen.when = true;
            if (/^- \*\*THEN\*\*/.test(l)) scen.then = true;
            if (/^- \*\*Test\*\*:.*`/.test(l)) scen.test = true;
        } else if (req && /\b(SHALL|MUST)\b/.test(l)) req.shall = true;
    }
    close();
    if (reqs.length === 0) err((range.Requirements?.[0] ?? 1), 'no "### Requirement:" found');
    const seen = new Set();
    for (const r of reqs) {
        if (seen.has(r.id)) err(r.i + 1, `duplicate requirement id ${r.id}`);
        seen.add(r.id);
        if (!r.shall) err(r.i + 1, `${r.id}: statement needs SHALL or MUST before its first scenario`);
        if (r.scenarios === 0) err(r.i + 1, `${r.id}: needs at least one scenario`);
    }
}

// Tasks.
const taskPaths = new Set();
const referenced = new Set();
{
    const tasks = [];
    let t = null;
    for (const { l, i, code } of body('Tasks')) {
        for (const id of l.match(/\bR\d+\.S\d+\b/g) ?? []) {
            referenced.add(id);
            if (!scenarioIds.has(id)) err(i + 1, `task references unknown scenario ${id}`);
        }
        for (const b of backticked(l)) if (PATHISH.test(b)) taskPaths.add(b.replace(/:\d+(-\d+)?$/, ''));
        if (code) continue;
        if (/^### /.test(l)) {
            const m = l.match(/^### Task (\d+) — \S/);
            if (!m) err(i + 1, 'heading must be "### Task <n> — <commit subject>"');
            t = { n: m ? Number(m[1]) : -1, i, steps: [], owns: false, commit: false, noTest: false };
            tasks.push(t);
            continue;
        }
        if (!t) continue;
        if (/^Owns:.*`/.test(l)) t.owns = true;
        if (/^Commit: `.+`\s*$/.test(l)) t.commit = true;
        if (/^No test: \S/.test(l)) t.noTest = true;
        const s = l.match(/^\s*- \[ \] (\d+)\.(\d+) /);
        if (s) {
            if (Number(s[1]) !== t.n) err(i + 1, `step ${s[1]}.${s[2]} sits under Task ${t.n}`);
            if (!l.includes('`')) err(i + 1, 'step has no backticked anchor or command');
            t.steps.push({ i, l, red: /expect FAIL/.test(l), pass: /expect PASS/.test(l) });
        } else if (/^\s*- \[[ xX]\]/.test(l)) err(i + 1, 'step must read "- [ ] <task>.<step> …"');
    }
    tasks.forEach((task, k) => {
        if (task.n !== k + 1) err(task.i + 1, `tasks must be numbered 1..n in order; found Task ${task.n}`);
        if (!task.owns) err(task.i + 1, `Task ${task.n}: missing "Owns: \`path\`, …" line`);
        if (!task.commit) err(task.i + 1, `Task ${task.n}: missing "Commit: \`type(scope): subject\`" line`);
        if (task.steps.length === 0) err(task.i + 1, `Task ${task.n}: no steps`);
        const red = task.steps.findIndex((s) => s.red);
        if (red < 0 && !task.noTest)
            err(task.i + 1, `Task ${task.n}: needs a RED step ("→ expect FAIL with …") or a "No test: <reason>" line`);
        if (red >= 0 && !task.steps.slice(red + 1).some((s) => s.pass))
            err(task.steps[red].i + 1, `Task ${task.n}: no "→ expect PASS" step after the RED step`);
    });
    if (tasks.length === 0) err(range.Tasks?.[0] ?? 1, 'no "### Task" found');
    if (tasks.length > 6) err(range.Tasks[0], `${tasks.length} tasks; one issue is at most 6 commits — split it`);
    if (taskPaths.size > 30) err(range.Tasks[0], `${taskPaths.size} distinct files in Tasks; at most 30 — split it`);
}
for (const id of scenarioIds.keys()) if (!referenced.has(id)) err(scenarioIds.get(id) + 1, `scenario ${id} is not referenced by any task step`);

// Run lines carry an expected outcome; vague words and placeholders in strict sections.
lines.forEach((l, i) => {
    const sec = sectionOf(i);
    if (inCode[i] || !sec) return;
    if (/\bRun: /.test(l) && !/(→|->) expect (PASS|FAIL)/.test(l))
        err(i + 1, 'Run: line needs "→ expect PASS" or "→ expect FAIL with `text`"');
    if (/\bRun: [^`]/.test(l)) err(i + 1, 'Run: command must be backticked');
    if (sec === 'Verification' && /\bRun: /.test(l)) {
        const cmd = backticked(l)[0] ?? '';
        if (/\bnpm (run )?test(\s|$)|\btest:[a-z][a-z-]*\b|\bvitest run\s*$|\bvitest run --project\b/.test(cmd))
            err(i + 1, `Verification runs the whole suite (\`${cmd}\`); name the touched test files instead`);
    }
    if (!STRICT.has(sec)) return;
    const prose = stripInline(l);
    for (const re of VAGUE) {
        const m = prose.match(re);
        if (m) err(i + 1, `vague word "${m[0]}" in ${sec} — decide it`);
    }
    const ph = prose.match(/<[A-Za-z][^>]*>/);
    if (ph) err(i + 1, `placeholder ${ph[0]} left in ${sec}`);
});
for (const sec of ['Why', 'What Changes', 'Out of Scope', 'Impact', 'Context']) {
    for (const { l, i, code } of body(sec)) {
        const ph = !code && stripInline(l).match(/<[A-Za-z][^>]*>/);
        if (ph) err(i + 1, `placeholder ${ph[0]} left in ${sec}`);
    }
}

// Anchors: paths exist, `path` › `symbol` occurs in the file. Lines marked (new) are exempt.
const fileCache = new Map();
const readRepo = (p) => {
    if (!fileCache.has(p)) {
        const full = join(root, p);
        let v = null;
        try {
            if (statSync(full).isFile()) v = readFileSync(full, 'utf8');
            else v = '';
        } catch {
            v = null;
        }
        fileCache.set(p, v);
    }
    return fileCache.get(p);
};
const PREREQ = /^- Prerequisite slices:/;
const countOf = (src, sub) => (sub ? src.split(sub).length - 1 : 0);
lines.forEach((l, i) => {
    if (inCode[i]) return;
    if (PREREQ.test(l)) {
        for (const b of backticked(l)) {
            if (!PATHISH.test(b) || /[*<>]/.test(b)) continue;
            const p = b.replace(/:\d+(-\d+)?$/, '');
            if (readRepo(p) === null)
                err(i + 1, `prerequisite not in the base branch: \`${p}\` is missing — wait for it to merge or base the spec on its branch`);
        }
        return;
    }
    if (/\(new\)/.test(l)) return;
    for (const b of backticked(l)) {
        if (!PATHISH.test(b) || /[*<>]/.test(b)) continue;
        const p = b.replace(/:\d+(-\d+)?$/, '');
        if (readRepo(p) === null) err(i + 1, `path \`${p}\` does not exist under the repo root (mark the line "(new)" if it is created)`);
    }
    for (const m of l.matchAll(/`([^`\s]+)`\s*›\s*`([^`]+)`/g)) {
        const p = m[1].replace(/:\d+(-\d+)?$/, '');
        const src = readRepo(p);
        if (!src) continue;
        const sym = m[2];
        const bare = sym.replace(/^['"]|['"]$/g, '').replace(/\(\)$/, '');
        if (sectionOf(i) === 'Tasks' && /replace/i.test(l)) {
            const k = countOf(src, sym);
            if (k > 1) {
                err(i + 1, `old text \`${sym}\` occurs ${k} times in \`${p}\`; quote a longer, unique span`);
                continue;
            }
        }
        if (!src.includes(sym) && !src.includes(bare)) err(i + 1, `symbol \`${sym}\` not found in \`${p}\``);
    }
});

// Impact names its base branch and its prerequisite slices.
{
    const impact = body('Impact').filter((x) => !x.code);
    if (!impact.some((x) => /^- Base branch:/.test(x.l))) err(range.Impact?.[0] ?? 1, 'Impact needs a "- Base branch:" line');
    if (!impact.some((x) => PREREQ.test(x.l))) err(range.Impact?.[0] ?? 1, 'Impact needs a "- Prerequisite slices:" line');
}

// Task blocks: line ranges, named tests, owned paths.
const taskBlocks = [];
for (const { l, i, code } of body('Tasks')) {
    if (!code && /^### Task /.test(l)) taskBlocks.push({ from: i, to: i, owns: new Set() });
    const blk = taskBlocks.at(-1);
    if (!blk) continue;
    blk.to = i;
    if (!code && /^Owns:/.test(l)) for (const b of backticked(l)) if (PATHISH.test(b)) blk.owns.add(b.replace(/:\d+(-\d+)?$/, ''));
}
const owned = new Set(taskBlocks.flatMap((b) => [...b.owns]));
const blockOf = (i) => taskBlocks.find((b) => b.from <= i && i <= b.to);

// `-t` filters: every test a Run line's filter selects is one the task names.
const TEST_CALL = /\b(describe|it|test)(?:\.\w+)*\(\s*(['"`])((?:(?!\2).)*)\2/g;
const DYNAMIC = /\b(?:it|test)\.(?:each|for)\b|\b(?:it|test)(?:\.\w+)*\(\s*`/;
const listTests = (src) => {
    const tests = [];
    const dynamic = [];
    const stack = [];
    let depth = 0;
    for (const line of src.split('\n')) {
        while (stack.length && stack.at(-1).depth >= depth) stack.pop();
        if (DYNAMIC.test(line)) dynamic.push(stack.map((d) => d.title).join(' '));
        for (const m of line.matchAll(TEST_CALL)) {
            if (m[2] === '`') continue;
            if (m[1] === 'describe') stack.push({ title: m[3], depth });
            else tests.push({ title: m[3], fullName: [...stack.map((d) => d.title), m[3]].join(' ') });
        }
        depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    }
    return { tests, dynamic };
};
lines.forEach((l, i) => {
    if (inCode[i] || sectionOf(i) !== 'Tasks' || !/\bRun: /.test(l)) return;
    const cmd = backticked(l)[0] ?? '';
    const m = cmd.match(/\bvitest run\s+(.*?)\s-t\s+(?:'([^']*)'|"([^"]*)")/);
    if (!m) return;
    const f = m[2] ?? m[3];
    const files = m[1].split(/\s+/).filter((a) => /\.[cm]?[jt]sx?$/.test(a));
    const blk = blockOf(i);
    let re;
    try {
        re = new RegExp(f);
    } catch {
        err(i + 1, `-t filter '${f}' is not a valid regular expression`);
        return;
    }
    const named = new Set();
    const blockLines = [];
    for (let k = blk?.from ?? i; k <= (blk?.to ?? i); k++) {
        if (inCode[k]) continue;
        blockLines.push(lines[k]);
        for (const b of backticked(lines[k])) {
            const q = b.match(/^(['"])(.*)\1$/);
            if (q) named.add(q[2]);
        }
    }
    for (const file of files) {
        const src = readRepo(file);
        if (src === null) {
            if (!blockLines.some((x) => x.includes(file) && /\(new\)/.test(x))) err(i + 1, `cannot read \`${file}\` to check -t '${f}'`);
            continue;
        }
        const { tests, dynamic } = listTests(src);
        for (const t of tests) {
            if (re.test(t.fullName) && !named.has(t.title) && !named.has(t.fullName))
                err(i + 1, `-t '${f}' also selects '${t.fullName}' in \`${file}\`; narrow the filter`);
        }
        if (dynamic.some((prefix) => re.test(prefix))) warn(i + 1, `cannot list dynamic test titles in \`${file}\``);
    }
});

// Ripple: a snippet that adds a required field or parameter lists every site that must change.
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'coverage', '.git']);
const walkSources = (dir, out = []) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) {
            if (!SKIP_DIRS.has(e.name)) walkSources(join(dir, e.name), out);
        } else if (/\.tsx?$/.test(e.name)) out.push(join(dir, e.name));
    }
    return out;
};
const braceBody = (src, from) => {
    let depth = 0;
    for (let k = from; k < src.length; k++) {
        if (src[k] === '{') depth++;
        else if (src[k] === '}' && --depth === 0) return src.slice(from + 1, k);
    }
    return null;
};
// Comments blanked to spaces (offsets and newlines kept), strings left alone.
const blankComments = (src) => {
    let out = '';
    for (let k = 0; k < src.length; k++) {
        const c = src[k];
        if (c === "'" || c === '"' || c === '`') {
            let e = k + 1;
            for (; e < src.length && src[e] !== c; e++) if (src[e] === '\\') e++;
            out += src.slice(k, e + 1);
            k = e;
        } else if (c === '/' && src[k + 1] === '/') {
            let e = src.indexOf('\n', k);
            if (e < 0) e = src.length;
            out += ' '.repeat(e - k);
            k = e - 1;
        } else if (c === '/' && src[k + 1] === '*') {
            let e = src.indexOf('*/', k + 2);
            e = e < 0 ? src.length : e + 2;
            out += src.slice(k, e).replace(/[^\n]/g, ' ');
            k = e - 1;
        } else out += c;
    }
    return out;
};
// Members of an interface or object type body: split at `;`, `,` and newlines outside any bracket.
const splitMembers = (inner) => {
    const parts = [];
    let depth = 0;
    let from = 0;
    for (let k = 0; k < inner.length; k++) {
        const c = inner[k];
        if (c === "'" || c === '"' || c === '`') {
            for (k++; k < inner.length && inner[k] !== c; k++) if (inner[k] === '\\') k++;
        } else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
        else if (depth === 0 && (c === ';' || c === ',' || c === '\n')) {
            parts.push(inner.slice(from, k));
            from = k + 1;
        }
    }
    parts.push(inner.slice(from));
    return parts;
};
const interfaceFields = (source, name) => {
    const src = blankComments(source);
    const m = src.match(new RegExp(`(?:interface\\s+${name}\\b[^{]*|type\\s+${name}\\s*=\\s*)\\{`));
    if (!m) return null;
    const inner = braceBody(src, m.index + m[0].length - 1);
    if (inner === null) return null;
    const fields = new Map();
    for (const part of splitMembers(inner)) {
        const f = part.match(/^\s*(?:readonly\s+)?(\w+)(\?)?\s*:/);
        if (f) fields.set(f[1], !f[2]);
    }
    return fields;
};
const FN_DECL = (name) => new RegExp(`function\\s+${name}\\s*(?:<[^(]*>)?\\(`, 'g');
const requiredParams = (source, name) => {
    const src = blankComments(source);
    const m = src.match(FN_DECL(name));
    if (!m) return null;
    const at = src.search(FN_DECL(name));
    const list = scanList(src, at + m[0].length);
    if (!list) return null;
    const merged = [];
    let acc = null;
    for (const part of list.parts) {
        acc = acc === null ? part : `${acc},${part}`;
        const open = (acc.match(/</g) ?? []).length - (acc.replace(/=>/g, '').match(/>/g) ?? []).length;
        if (open <= 0) {
            merged.push(acc);
            acc = null;
        }
    }
    if (acc !== null) return null;
    return merged.filter((x) => {
        const t = x.trim().replace(/\n/g, ' ');
        return !(t.startsWith('...') || t.startsWith('this:') || /^[^:=]*\?\s*:/.test(t) || t.replace(/=>/g, '').includes('='));
    }).length;
};
// Top-level comma-separated parts of the bracketed span that opens just before `start`, and where it
// closes. Strings are skipped; `<>` is not a bracket here. null when the span never closes.
const scanList = (src, start) => {
    const parts = [];
    let depth = 1;
    let from = start;
    for (let k = start; k < src.length; k++) {
        const c = src[k];
        if (c === "'" || c === '"' || c === '`') {
            for (k++; k < src.length && src[k] !== c; k++) if (src[k] === '\\') k++;
        } else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) {
            if (--depth === 0) {
                parts.push(src.slice(from, k));
                return { parts: parts.filter((x) => x.trim()), end: k };
            }
        } else if (c === ',' && depth === 1) {
            parts.push(src.slice(from, k));
            from = k + 1;
        }
    }
    return null;
};
// Whether the object literal whose `{` is at `open` carries every field: ok, break, or unknown
// (a spread or computed key could supply the missing field).
const judgeLiteral = (text, open, fields) => {
    const list = scanList(text, open + 1);
    if (!list) return 'unknown';
    const keys = new Set();
    let opaque = false;
    for (const part of list.parts) {
        const k = part.trim().match(/^(?:['"]?([\w$]+)['"]?)\s*(?::|\(|$)/);
        if (k) keys.add(k[1]);
        else opaque = true;
    }
    if (fields.every((f) => keys.has(f))) return 'ok';
    return opaque ? 'unknown' : 'break';
};
// The `{` of the object literal that ends just before `end`, scanning backwards; null if none.
const literalBefore = (text, end) => {
    let k = end - 1;
    while (k >= 0 && /\s/.test(text[k])) k--;
    if (text[k] !== '}') return null;
    let depth = 0;
    for (; k >= 0; k--) {
        if (text[k] === '}') depth++;
        else if (text[k] === '{' && --depth === 0) return k;
    }
    return null;
};
const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
// What the `{` at `k` opens: a control block (`ctl`), a function body (`fn`) or an object literal (`lit`).
const blockKind = (text, k) => {
    const before = text.slice(Math.max(0, k - 2000), k).trimEnd();
    if (before.endsWith('=>')) return 'fn';
    if (before.endsWith(')')) {
        let depth = 0;
        let j = before.length - 1;
        for (; j >= 0; j--) {
            if (before[j] === ')') depth++;
            else if (before[j] === '(' && --depth === 0) break;
        }
        if (j < 0) return 'lit';
        return CONTROL.has(before.slice(0, j).match(/([\w$]+)\s*$/)?.[1] ?? '') ? 'ctl' : 'fn';
    }
    return /\b(?:else|try|finally|do|catch)$/.test(before) ? 'ctl' : 'lit';
};
// Offsets just after each `return` that belongs to the body itself: not inside a nested function or literal.
const ownReturns = (text, from, end) => {
    const stack = [];
    const found = [];
    for (let k = from; k < end; k++) {
        const c = text[k];
        if (c === "'" || c === '"' || c === '`') {
            for (k++; k < end && text[k] !== c; k++) if (text[k] === '\\') k++;
        } else if (c === '{') stack.push(blockKind(text, k));
        else if (c === '}') stack.pop();
        else if (c === 'r' && text.startsWith('return', k) && !/[\w$]/.test(text[k - 1] ?? ' ') && !/[\w$]/.test(text[k + 6] ?? ' ') && stack.every((x) => x === 'ctl'))
            found.push(k + 6);
    }
    return found;
};
const verdictOfReturn = (text, pos, fields) => {
    const lit = text.slice(pos).match(/^\s*\(?\s*\{/);
    return lit ? judgeLiteral(text, pos + lit[0].length - 1, fields) : 'unknown';
};
// Verdicts for every construction of the changed interface on one line, and whether a mention of it
// stayed unaccounted for (a form this parser does not know).
const interfaceVerdicts = (text, name, offset, line, fields) => {
    const out = [];
    const covered = new Set();
    const at = (re, cb) => {
        for (const m of line.matchAll(new RegExp(re.source, 'g'))) {
            covered.add(m.index + m[0].indexOf(name));
            cb(m);
        }
    };
    at(new RegExp(`:\\s*${name}\\s*=\\s*\\{`), (m) => out.push(judgeLiteral(text, offset + m.index + m[0].length - 1, fields)));
    at(new RegExp(`:\\s*${name}\\[\\]\\s*=\\s*\\[`), () => out.push('unknown'));
    at(new RegExp(`<${name}>\\s*\\{`), (m) => out.push(judgeLiteral(text, offset + m.index + m[0].length - 1, fields)));
    at(new RegExp(`\\b(?:satisfies|as)\\s+${name}\\b`), (m) => {
        const open = literalBefore(text, offset + m.index);
        out.push(open === null ? 'unknown' : judgeLiteral(text, open, fields));
    });
    at(new RegExp(`\\)\\s*:\\s*(?:Promise<${name}>|(${name}\\[\\])|${name})\\s*(\\{|=>)`), (m) => {
        const arrow = m[2] === '=>';
        const bodyAt = offset + m.index + m[0].length;
        if (m[1]) return out.push('unknown');
        let from = bodyAt;
        let end = null;
        if (!arrow) end = scanList(text, bodyAt)?.end ?? null;
        else {
            const rest = text.slice(bodyAt);
            const lit = rest.match(/^\s*\(\s*\{/);
            if (lit) return out.push(judgeLiteral(text, bodyAt + lit[0].length - 1, fields));
            const block = rest.match(/^\s*\{/);
            if (block) {
                from = bodyAt + block[0].length;
                end = scanList(text, from)?.end ?? null;
            }
        }
        if (end === null) return out.push('unknown');
        const returns = ownReturns(text, from, end);
        if (returns.length === 0) out.push('unknown');
        for (const pos of returns) out.push(verdictOfReturn(text, pos, fields));
    });
    for (const m of line.matchAll(new RegExp(`:\\s*${name}(?:\\[\\])?\\s*(?=[,);]|$)`, 'g'))) covered.add(m.index + m[0].indexOf(name));
    const other = [...line.matchAll(new RegExp(`\\b${name}\\b`, 'g'))].some((w) => !covered.has(w.index));
    return { out, other };
};
const callVerdicts = (text, name, offset, line, required) => {
    const out = [];
    const covered = new Set();
    for (const m of line.matchAll(new RegExp(`(?<!function\\s)\\b${name}\\(`, 'g'))) {
        covered.add(m.index);
        const list = scanList(text, offset + m.index + m[0].length);
        const before = text.slice(0, offset + m.index);
        const rest = list ? text.slice(list.end + 1) : '';
        if (
            !list ||
            /\.\s*$/.test(before) ||
            /\bnew\s+$/.test(before) ||
            /^\s*(?:\{|:[^;=({]*\{)/.test(rest) ||
            list.parts.some((x) => x.trim().startsWith('...'))
        )
            out.push('unknown');
        else out.push(list.parts.length >= required ? 'ok' : 'break');
    }
    const other = [...line.matchAll(new RegExp(`\\b${name}\\b`, 'g'))].some((w) => !covered.has(w.index));
    return { out, other };
};
// 'site' when some construction certainly breaks, 'other' when one cannot be decided or a mention is of
// a form the parser does not know, 'none' when every mention is an import, a plain annotation or satisfied.
const classify = (source, name, change) => {
    const src = blankComments(source);
    if (new RegExp(`\\b(?:interface|type|class|enum|function|const|let|var)\\s+${name}\\b`).test(src)) return 'other';
    const word = new RegExp(`\\b${name}\\b`);
    let verdicts = [];
    let other = false;
    let inImport = false;
    let offset = 0;
    for (const line of src.split('\n')) {
        const lineStart = offset;
        offset += line.length + 1;
        const importLike = inImport || /^\s*import\b/.test(line) || /^\s*export\b.*\bfrom\b/.test(line);
        if (/^\s*import\b/.test(line) && !/\bfrom\b/.test(line)) inImport = true;
        else if (inImport && /\bfrom\b/.test(line)) inImport = false;
        if (!word.test(line) || importLike) continue;
        const found = change.fn
            ? callVerdicts(src, name, lineStart, line, change.required)
            : interfaceVerdicts(src, name, lineStart, line, change.fields);
        verdicts = verdicts.concat(found.out);
        if (found.other) other = true;
    }
    if (verdicts.includes('break')) return 'site';
    return other || verdicts.includes('unknown') ? 'other' : 'none';
};
lines.forEach((l, i) => {
    if (inCode[i] || sectionOf(i) !== 'Tasks') return;
    for (const m of l.matchAll(/`([^`\s]+)`\s*›\s*`(\w+)`/g)) {
        const p = m[1].replace(/:\d+(-\d+)?$/, '');
        const name = m[2];
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === '') j++;
        const open = lines[j]?.trim().match(/^(`{3,}|~{3,})(ts|tsx)\s*$/);
        if (!open) continue;
        const block = [];
        for (let k = j + 1; k < lines.length && !lines[k].trim().startsWith(open[1]); k++) block.push(lines[k].trim() === '' ? '' : lines[k].replace(/^\s{0,6}/, ''));
        const snippet = block.join('\n');
        const src = readRepo(p);
        if (!src) continue;
        let change = null;
        const after = interfaceFields(snippet, name);
        const before = interfaceFields(src, name);
        if (after && before) {
            const added = [...after].filter(([f, req]) => req && before.get(f) !== true).map(([f]) => f);
            if (added.length) change = { fn: false, fields: added, what: `required \`${added[0]}\` added` };
        } else {
            const overloads = Math.max(
                (blankComments(src).match(FN_DECL(name)) ?? []).length,
                (blankComments(snippet).match(FN_DECL(name)) ?? []).length
            );
            const a = requiredParams(snippet, name);
            const b = requiredParams(src, name);
            if (overloads > 1)
                unverified.push(`unverified: \`${p}\` declares overloads of \`${name}\` — the reviewer checks its callers`);
            else if (a !== null && b !== null) {
                if (a > b) change = { fn: true, required: a, what: 'required parameter added' };
            } else if (!after && new RegExp(`\\b(?:type|class|enum|const|let|var)\\s+${name}\\b`).test(snippet))
                unverified.push(
                    `unverified: \`${p}\` › \`${name}\` changes in a form the lint cannot compare — the reviewer checks its construction sites and callers`
                );
        }
        if (!change) continue;
        const own = new Set([...owned, p]);
        for (const full of walkSources(root)) {
            const rel = relative(root, full).split('\\').join('/');
            if (own.has(rel) || rel === p) continue;
            let text;
            try {
                text = readFileSync(full, 'utf8');
            } catch {
                unverified.push(`unverified: \`${rel}\` could not be read — the reviewer checks it`);
                continue;
            }
            if (!new RegExp(`\\b${name}\\b`).test(text)) continue;
            const kind = classify(text, name, change);
            if (kind === 'site') err(i + 1, `\`${rel}\` constructs \`${name}\` (${change.what}) but no task owns it`);
            else if (kind === 'other')
                unverified.push(`unverified: \`${rel}\` mentions \`${name}\` in a form the lint cannot classify — the reviewer checks it`);
        }
    }
});

// Code the executor pastes must not carry a ticket key (comments, strings, commit lines).
lines.forEach((l, i) => {
    const key = (inCode[i] || /^Commit: /.test(l)) && l.match(/\b[A-Z][A-Z0-9]+-\d+\b/);
    if (key) err(i + 1, `ticket key ${key[0]} in code or a commit line — keys stay out of the repo`);
});

// Size and anonymity.
if (text.length > 50000) warn(1, `${text.length} characters; a spec this long is hard to follow — consider splitting`);
lines.forEach((l, i) => {
    for (const m of l.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? []) warn(i + 1, `email-like "${m}" — anonymize`);
    for (const m of l.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi) ?? [])
        warn(i + 1, `UUID "${m}" — a real id? anonymize`);
    if (inCode[i]) return;
    for (const m of stripInline(l).matchAll(/(?:^|[\s(/"'])((?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|cloud|dev|app|co))\b/gi)) {
        if (!HOST_ALLOW.test(m[1])) warn(i + 1, `hostname "${m[1]}" — a real deployment? anonymize`);
    }
});

for (const f of [...findings, ...unverified]) console.log(f);
const errors = findings.filter((f) => f.startsWith('ERROR')).length;
console.log(`lint-spec: ${errors} error(s), ${findings.length - errors} warning(s), ${unverified.length} unverified`);
process.exit(errors ? 1 : 0);
