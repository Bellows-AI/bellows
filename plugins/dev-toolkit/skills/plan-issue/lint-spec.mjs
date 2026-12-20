#!/usr/bin/env node
// Lint a plan-issue spec (v1) so a literal executor can follow it without deciding anything.
//
//   node lint-spec.mjs <spec.md> <repo-root>
//
// Prints one `ERROR line N: …` / `WARN line N: …` per finding, then a summary line.
// Exit: 0 clean (warnings allowed), 1 errors found, 2 usage.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

// Impact names its base branch, its prerequisite slices and the checklist lines.
const IMPACT_LINES = [
    'Code',
    'Tests',
    'Docs',
    'User docs (`site/`)',
    'Owning doc row',
    'Doc cap',
    'Lanes',
    'Browser e2e specs',
    'Migrations',
    'Other executor / counterpart',
];
const SITE_LINE = 'User docs (`site/`)';
const impactValue = (l, label) => l.slice(`- ${label}:`.length).trim();
const impactIsBareNone = (l, label) => /^none\b/i.test(impactValue(l, label)) && !/^none\s*—\s*\S/i.test(impactValue(l, label));
{
    const impact = body('Impact').filter((x) => !x.code);
    if (!impact.some((x) => /^- Base branch:/.test(x.l))) err(range.Impact?.[0] ?? 1, 'Impact needs a "- Base branch:" line');
    if (!impact.some((x) => PREREQ.test(x.l))) err(range.Impact?.[0] ?? 1, 'Impact needs a "- Prerequisite slices:" line');
    // Every other Impact line is present, and a `none` carries its reason.
    for (const label of IMPACT_LINES) {
        const row = impact.find((x) => x.l.startsWith(`- ${label}:`));
        if (!row) err(range.Impact?.[0] ?? 1, `Impact needs a "- ${label}:" line`);
        else if (impactIsBareNone(row.l, label)) err(row.i + 1, `Impact "${label}: none" needs a reason ("none — why")`);
    }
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
const walkSources = (dir, out = [], skip = SKIP_DIRS) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) {
            if (!skip.has(e.name)) walkSources(join(dir, e.name), out, skip);
        } else if (/\.tsx?$/.test(e.name)) out.push(join(dir, e.name));
    }
    return out;
};
// The check parses TypeScript with the compiler API resolved from the repo under review, so the
// plugin ships no parser of its own; syntax only, no program and no type-check.
let repoReq;
const repoRequire = () => {
    repoReq ??= createRequire(join(resolve(root), 'package.json'));
    return repoReq;
};
let tsLib;
const loadTs = () => {
    if (tsLib === undefined) {
        try {
            tsLib = repoRequire()('typescript');
        } catch {
            tsLib = null;
        }
    }
    return tsLib;
};
const parseTs = (ts, text, file) =>
    ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const walkAst = (ts, node, visit) => {
    visit(node);
    ts.forEachChild(node, (c) => walkAst(ts, c, visit));
};
const nameText = (ts, n) =>
    n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;
const STRIP_EXT = /\.(?:[mc]?[jt]sx?)$/;
const resolvesTo = (spec, rel, p) => {
    if (!spec.startsWith('.')) return false;
    const base = posix.normalize(posix.join(posix.dirname(rel), spec)).replace(STRIP_EXT, '');
    const target = p.replace(STRIP_EXT, '');
    return base === target || `${base}/index` === target;
};

// Members of the interface or object type `name` in a file (declarations merged): a Map of member name
// to whether it is required (properties and methods alike), and how many members have no readable name.
const typeMembers = (ts, sf, name) => {
    const fields = new Map();
    let found = false;
    let opaque = 0;
    for (const st of sf.statements) {
        let members = null;
        if (ts.isInterfaceDeclaration(st) && st.name.text === name) members = st.members;
        else if (ts.isTypeAliasDeclaration(st) && st.name.text === name && ts.isTypeLiteralNode(st.type)) members = st.type.members;
        if (!members) continue;
        found = true;
        for (const m of members) {
            const k = ts.isPropertySignature(m) || ts.isMethodSignature(m) ? nameText(ts, m.name) : null;
            if (k === null) opaque++;
            else fields.set(k, (fields.get(k) ?? false) || !m.questionToken);
        }
    }
    return found ? { fields, opaque } : null;
};
const functionDecls = (ts, sf, name) => sf.statements.filter((st) => ts.isFunctionDeclaration(st) && st.name?.text === name);
const requiredCount = (ts, fn) =>
    fn.parameters.filter((x) => !x.questionToken && !x.initializer && !x.dotDotDotToken && !(ts.isIdentifier(x.name) && x.name.text === 'this')).length;
const declaresName = (ts, sf, name) =>
    sf.statements.some(
        (st) =>
            ((ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isFunctionDeclaration(st)) &&
                st.name?.text === name) ||
            (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name))
    );

// Whether an object literal carries every field: ok, break, or unknown (a spread or computed key could supply it).
const judgeLiteral = (ts, lit, fields) => {
    const keys = new Set();
    let opaque = false;
    for (const prop of lit.properties) {
        const k = ts.isSpreadAssignment(prop) || !prop.name || ts.isComputedPropertyName(prop.name) ? null : nameText(ts, prop.name);
        if (k === null) opaque = true;
        else keys.add(k);
    }
    if (fields.every((f) => keys.has(f))) return 'ok';
    return opaque ? 'unknown' : 'break';
};
const unwrap = (ts, e) => {
    let x = e;
    while (x && ts.isParenthesizedExpression(x)) x = x.expression;
    return x;
};
const judgeExpr = (ts, e, fields) => {
    const x = unwrap(ts, e);
    return x && ts.isObjectLiteralExpression(x) ? judgeLiteral(ts, x, fields) : 'unknown';
};
const judgeArray = (ts, e, fields) => {
    const x = unwrap(ts, e);
    return x && ts.isArrayLiteralExpression(x) ? x.elements.map((el) => judgeExpr(ts, el, fields)) : ['unknown'];
};
// Return expressions of a function body itself: nested functions and classes are other scopes.
const ownReturns = (ts, body) => {
    const out = [];
    const visit = (n) => {
        if (ts.isReturnStatement(n)) out.push(n.expression);
        else if (n === body || !(ts.isFunctionLike(n) || ts.isClassLike(n))) ts.forEachChild(n, visit);
    };
    visit(body);
    return out;
};
const NAME_POSITION = (ts, n) => {
    const par = n.parent;
    if (ts.isImportSpecifier(par) || ts.isImportClause(par) || ts.isNamespaceImport(par) || ts.isExportSpecifier(par) || ts.isImportEqualsDeclaration(par)) return true;
    if (ts.isPropertyAccessExpression(par)) return par.name === n;
    return (
        (ts.isPropertyAssignment(par) || ts.isPropertySignature(par) || ts.isMethodDeclaration(par) || ts.isMethodSignature(par) || ts.isPropertyDeclaration(par) || ts.isGetAccessor(par) || ts.isSetAccessor(par) || ts.isEnumMember(par)) &&
        par.name === n
    );
};

// 'site' when some construction certainly breaks, 'other' when one cannot be decided or a mention is of a
// form this check does not know, 'none' when every mention is an import, a plain annotation or satisfied.
const classify = (ts, text, rel, p, name, change) => {
    const sf = parseTs(ts, text, rel);
    if (declaresName(ts, sf, name)) return 'other';
    const locals = new Set();
    let foreign = false;
    for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteral(st.moduleSpecifier)) continue;
        const nb = st.importClause.namedBindings;
        const names = nb && ts.isNamedImports(nb) ? nb.elements.filter((el) => (el.propertyName ?? el.name).text === name).map((el) => el.name.text) : [];
        if (st.importClause.name?.text === name) foreign = true;
        if (!names.length) continue;
        if (resolvesTo(st.moduleSpecifier.text, rel, p)) for (const n of names) locals.add(n);
        else foreign = true;
    }
    if (foreign) return 'other';
    if (!locals.size) locals.add(name);
    const refersTo = (t) => !!t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && locals.has(t.typeName.text);
    const verdicts = [];
    const consumed = new Set();
    // A type that is the changed interface, an array of it, or (for a return type) a promise of it.
    const shape = (t, promise) => {
        if (refersTo(t)) return { id: t.typeName, array: false };
        if (t && ts.isArrayTypeNode(t) && refersTo(t.elementType)) return { id: t.elementType.typeName, array: true };
        if (promise && t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && t.typeName.text === 'Promise' && t.typeArguments?.length === 1)
            return shape(t.typeArguments[0], false);
        return null;
    };
    walkAst(ts, sf, (n) => {
        if (change.fn) {
            if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
                const callee = unwrap(ts, n.expression);
                if (ts.isPropertyAccessExpression(callee) && callee.name.text === name) verdicts.push('unknown');
                else if (ts.isIdentifier(callee) && locals.has(callee.text)) {
                    consumed.add(callee);
                    const args = n.arguments ?? [];
                    if (ts.isNewExpression(n) || args.some((x) => ts.isSpreadElement(x))) verdicts.push('unknown');
                    else verdicts.push(args.length >= change.required ? 'ok' : 'break');
                }
            }
            return;
        }
        if (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isParameter(n) || ts.isPropertySignature(n)) {
            const sh = shape(n.type, false);
            if (!sh) return;
            consumed.add(sh.id);
            if (ts.isPropertySignature(n) || !n.initializer) return;
            if (sh.array) verdicts.push(...judgeArray(ts, n.initializer, change.fields));
            else verdicts.push(judgeExpr(ts, n.initializer, change.fields));
        } else if (ts.isSatisfiesExpression?.(n)) {
            const sh = shape(n.type, false);
            if (!sh) return;
            consumed.add(sh.id);
            verdicts.push(sh.array ? judgeArray(ts, n.expression, change.fields).find((v) => v !== 'ok') ?? 'ok' : judgeExpr(ts, n.expression, change.fields));
        } else if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) {
            // An assertion opts out of completeness: valid whatever the literal lacks.
            const sh = shape(n.type, false);
            if (sh) consumed.add(sh.id);
        } else if (ts.isFunctionLike(n) && n.type && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isGetAccessor(n))) {
            const sh = shape(n.type, true);
            if (!sh) return;
            consumed.add(sh.id);
            if (!n.body) return;
            const exprs = ts.isBlock(n.body) ? ownReturns(ts, n.body) : [n.body];
            if (exprs.length === 0) verdicts.push('unknown');
            for (const e of exprs) verdicts.push(...(sh.array ? judgeArray(ts, e, change.fields) : [judgeExpr(ts, e, change.fields)]));
        }
    });
    let other = false;
    walkAst(ts, sf, (n) => {
        if (ts.isIdentifier(n) && locals.has(n.text) && !consumed.has(n) && !NAME_POSITION(ts, n)) other = true;
    });
    if (verdicts.includes('break')) return 'site';
    return other || verdicts.includes('unknown') ? 'other' : 'none';
};

// The fenced block that follows Tasks line `i` (the next non-blank line opens it), dedented by up to 6 spaces.
const snippetAfter = (i, langs = 'ts|tsx|js|mjs|cjs') => {
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    const open = lines[j]?.trim().match(new RegExp(`^(\`{3,}|~{3,})(${langs})\\s*$`));
    if (!open) return null;
    const block = [];
    for (let k = j + 1; k < lines.length && !lines[k].trim().startsWith(open[1]); k++)
        block.push(lines[k].trim() === '' ? '' : lines[k].replace(/^\s{0,6}/, ''));
    return { lang: open[2], text: block.join('\n'), step: i };
};

let tsMissing = false;
lines.forEach((l, i) => {
    if (inCode[i] || sectionOf(i) !== 'Tasks') return;
    for (const m of l.matchAll(/`([^`\s]+)`\s*›\s*`(\w+)`/g)) {
        const p = m[1].replace(/:\d+(-\d+)?$/, '');
        const name = m[2];
        const snip = snippetAfter(i, 'ts|tsx');
        if (!snip) continue;
        const snippet = snip.text;
        const src = readRepo(p);
        if (!src) continue;
        const ts = loadTs();
        if (!ts) {
            if (!tsMissing)
                unverified.push('unverified: typescript could not be resolved from the repo root — construction sites and call sites of changed signatures were not checked');
            tsMissing = true;
            continue;
        }
        const after = parseTs(ts, snippet, `snippet.${snip.lang}`);
        const before = parseTs(ts, src, p);
        const afterType = typeMembers(ts, after, name);
        const beforeType = typeMembers(ts, before, name);
        let change = null;
        if (afterType && beforeType) {
            const added = [...afterType.fields].filter(([f, req]) => req && beforeType.fields.get(f) !== true).map(([f]) => f);
            if (added.length) change = { fn: false, fields: added, what: `required \`${added[0]}\` added` };
            if (afterType.opaque > beforeType.opaque)
                unverified.push(`unverified: \`${p}\` › \`${name}\` gains a member the lint cannot read — the reviewer checks its construction sites`);
        } else {
            const fnsAfter = functionDecls(ts, after, name);
            const fnsBefore = functionDecls(ts, before, name);
            if (fnsAfter.length > 1 || fnsBefore.length > 1)
                unverified.push(`unverified: \`${p}\` declares overloads of \`${name}\` — the reviewer checks its callers`);
            else if (fnsAfter.length === 1 && fnsBefore.length === 1) {
                const a = requiredCount(ts, fnsAfter[0]);
                if (a > requiredCount(ts, fnsBefore[0])) change = { fn: true, required: a, what: 'required parameter added' };
            } else if (!afterType && declaresName(ts, after, name))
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
            const kind = classify(ts, text, rel, p, name, change);
            if (kind === 'site') err(i + 1, `\`${rel}\` constructs \`${name}\` (${change.what}) but no task owns it`);
            else if (kind === 'other')
                unverified.push(`unverified: \`${rel}\` mentions \`${name}\` in a form the lint cannot classify — the reviewer checks it`);
        }
    }
});

// Repository guardrails on the code a spec prescribes: the repo's Biome plugins run over every snippet and the
// import-reach budget over every new test file. Both are named by the repo's own `.claude/spec-lint.json`;
// the tools resolve from the repo under review and the reach check executes the graph script it names.
const SNIPPET_DEADLINE_MS = 60_000;
const CONFIG_REL = '.claude/spec-lint.json';
const SITE_LISTS = ['verbs', 'outputVerbs', 'preserve', 'cli', 'keys', 'limitWords'];
const SNIPPET_LANGS = 'ts|tsx|js|mjs|cjs';
const REACH_SKIP_DIRS = new Set([...SKIP_DIRS, 'playwright-report', 'artifacts']);
const snippets = [];
lines.forEach((l, i) => {
    if (inCode[i] || sectionOf(i) !== 'Tasks') return;
    const snip = snippetAfter(i, SNIPPET_LANGS);
    if (!snip) return;
    const anchored = l.match(/`([^`\s]+)`\s*›\s*`/);
    const path = (anchored ? anchored[1] : backticked(l).find((b) => PATHISH.test(b)))?.replace(/:\d+(-\d+)?$/, '');
    if (path) snippets.push({ ...snip, path, isNew: /\(new\)/.test(l) });
});

let guard = null;
const configFile = join(root, CONFIG_REL);
if (!existsSync(configFile)) unverified.push(`unverified: no ${CONFIG_REL} — snippet guardrails and reach budgets were not checked`);
else {
    try {
        guard = JSON.parse(readFileSync(configFile, 'utf8'));
        if (guard === null || typeof guard !== 'object' || Array.isArray(guard)) throw new Error('not a JSON object');
        for (const f of [guard.biomeConfig, guard.reach?.graph, guard.reach?.budget])
            if (f !== undefined && !existsSync(join(root, f))) throw new Error(`names missing file ${f}`);
        const rules = guard.impact;
        if (rules !== undefined) {
            if (rules === null || typeof rules !== 'object' || Array.isArray(rules)) throw new Error('impact is not an object');
            const site = rules.site;
            if (site !== undefined) {
                if (site === null || typeof site !== 'object' || Array.isArray(site)) throw new Error('impact.site is not an object');
                for (const k of SITE_LISTS) {
                    if (site[k] === undefined) continue;
                    if (!Array.isArray(site[k]) || site[k].some((w) => typeof w !== 'string' || w === ''))
                        throw new Error(`impact.site.${k} is not an array of non-empty strings`);
                }
            }
            if (rules.lanes !== undefined) {
                if (!Array.isArray(rules.lanes)) throw new Error('impact.lanes is not an array');
                rules.lanes.forEach((r, k) => {
                    if (typeof r?.owns !== 'string' || typeof r.line !== 'string') throw new Error(`impact.lanes[${k}] needs owns and line strings`);
                    try {
                        new RegExp(r.owns);
                    } catch (e) {
                        throw new Error(`impact.lanes[${k}].owns is not a regex: ${e.message}`);
                    }
                });
            }
        }
    } catch (e) {
        err(1, `${CONFIG_REL} ${e.message}`);
        guard = null;
    }
}

// A backstop for the common forms, not a parser: one sentence is a user-facing change when it holds a change verb
// and an interface object and no preservation word. The word lists come from the repository's config.
const escapeRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const inflect = (w) => {
    const stem = w.endsWith('e') ? w.slice(0, -1) : w;
    return `${escapeRe(w)}(?:s|es|ed|d|ing)?|${escapeRe(stem)}ing`;
};
const wordRe = (words, inflected) =>
    words.length ? new RegExp(`\\b(?:${words.map((w) => (inflected ? inflect(w) : escapeRe(w))).join('|')})\\b`, 'i') : null;
const SCREAMING = /`[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+`/;
const userFacingChange = (cfg, rows) => {
    const verb = wordRe(cfg.verbs ?? [], true);
    const output = wordRe(cfg.outputVerbs ?? [], true);
    const preserve = wordRe(cfg.preserve ?? [], false);
    const limit = wordRe(cfg.limitWords ?? [], false);
    const cli = (cfg.cli ?? []).length ? new RegExp(`\`(?:${cfg.cli.map(escapeRe).join('|')})\\b[^\`]*\``) : null;
    const keys = cfg.keys ?? [];
    for (const { l, i } of rows) {
        for (const sentence of l.split(/(?<=[.!?;])\s+/)) {
            if (!verb?.test(sentence) || preserve?.test(sentence)) continue;
            let what = null;
            let match = null;
            const pick = (m, label) => {
                if (m && !what) [what, match] = [label, m[0]];
            };
            pick(cli?.exec(sentence), 'a CLI command or flag');
            pick(SCREAMING.exec(sentence), 'an env var or config key');
            const key = keys.find((k) => sentence.includes(k));
            if (key) pick([key], 'a config key or tool');
            const tail = output ? sentence.slice(output.exec(sentence)?.index ?? sentence.length) : '';
            pick(/'[^']+'|"[^"]+"|`[^`]* [^`]*`/.exec(tail), 'a user-visible message');
            const lim = limit?.exec(sentence);
            if (lim && /\d/.test(sentence)) pick(lim, 'a limit');
            if (what) return { i, what, match };
        }
    }
    return null;
};

// The repository's own impact rules: where the spec's change needs user docs or a lane, `none` is refused.
if (guard?.impact) {
    const impactRow = (label) => body('Impact').find((x) => !x.code && x.l.startsWith(`- ${label}:`));
    const isNone = (label) => {
        const row = impactRow(label);
        return row !== undefined && /^none\b/i.test(impactValue(row.l, label));
    };
    if (isNone(SITE_LINE)) {
        const hit = userFacingChange(guard.impact.site ?? {}, [...body('What Changes'), ...body('Requirements')].filter((x) => !x.code));
        if (hit) err(hit.i + 1, `the spec changes ${hit.what} ("${hit.match}"); "User docs (site/): none" is refused`);
    }
    for (const { owns: pattern, line } of guard.impact.lanes ?? []) {
        const re = new RegExp(pattern);
        if (!isNone(line)) continue;
        for (const b of taskBlocks)
            for (const path of b.owns)
                if (re.test(path)) err(b.from + 1, `Owns \`${path}\` needs the "${line}" Impact line, not none`);
    }
}

const biomePlugins = (cfg) => (Array.isArray(cfg.plugins) ? cfg.plugins : []).map((p) => (typeof p === 'string' ? p : p?.path)).filter(Boolean);
const rootRel = (p) => p.split('\\').join('/');

// One scratch tree per snippet, so a later snippet for the same file never hides an earlier one.
const checkSnippets = (biome, cfgRel) => {
    const cfgDir = posix.dirname(cfgRel);
    const deadline = performance.now() + SNIPPET_DEADLINE_MS;
    let plugins;
    try {
        plugins = biomePlugins(JSON.parse(readFileSync(join(root, cfgRel), 'utf8')));
    } catch (e) {
        err(1, `${CONFIG_REL} biomeConfig ${cfgRel} is not readable JSON: ${e.message}`);
        return;
    }
    for (const sn of snippets) {
        const dir = mkdtempSync(join(tmpdir(), 'spec-snippet-'));
        try {
            for (const rel of [cfgRel, ...plugins.map((p) => posix.join(cfgDir, rootRel(p)))]) {
                mkdirSync(dirname(join(dir, rel)), { recursive: true });
                copyFileSync(join(root, rel), join(dir, rel));
            }
            mkdirSync(dirname(join(dir, sn.path)), { recursive: true });
            writeFileSync(join(dir, sn.path), `${sn.text}\n`);
            const run = spawnSync(process.execPath, [biome, 'lint', '--max-diagnostics=none', '--reporter=json', '--config-path', dirname(join(dir, cfgRel)), '.'], {
                cwd: dir,
                encoding: 'utf8',
                maxBuffer: 1 << 28,
                timeout: Math.max(1, Math.ceil(deadline - performance.now())),
                killSignal: 'SIGKILL',
            });
            const out = `${run.stdout ?? ''}`;
            const fail = (why) => err(sn.step + 1, `snippet check could not run: ${why}`);
            if (run.error || run.status === null) fail(run.error?.code === 'ETIMEDOUT' ? 'biome timed out' : `biome did not finish (${run.error?.message ?? run.signal})`);
            else if (/errored:/.test(out + (run.stderr ?? ''))) fail('a Biome plugin errored');
            else {
                let report = null;
                try {
                    report = JSON.parse(out.slice(out.indexOf('{')));
                } catch {}
                if (!report || !Array.isArray(report.diagnostics) || run.status > 1) fail(`biome exited ${run.status}`);
                else {
                    for (const d of report.diagnostics) {
                        if (d.category === 'plugin' && d.location?.path === sn.path)
                            err(sn.step + 1, `snippet for \`${sn.path}\` breaks ${d.message}`);
                    }
                    if (report.diagnostics.some((d) => d.category === 'parse'))
                        unverified.push(`unverified: snippet for \`${sn.path}\` is not checkable alone — the reviewer checks it`);
                }
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
};

if (guard?.biomeConfig && snippets.length) {
    let biome = null;
    try {
        biome = join(dirname(repoRequire().resolve('@biomejs/biome/package.json')), 'bin', 'biome');
    } catch {}
    if (!biome) unverified.push('unverified: @biomejs/biome could not be resolved from the repo root — snippets were not checked against its plugins');
    else checkSnippets(biome, rootRel(guard.biomeConfig));
}

// Reach: a new test file's snippet adds an edge to the import graph; the ceilings in the budget must still hold.
const reachOf = (analyze, texts) => {
    const { packages, hubs } = analyze(texts, { hubs: Number.POSITIVE_INFINITY });
    const out = {};
    for (const [pkg, { median }] of Object.entries(packages)) {
        const top = hubs.find((h) => h.file.startsWith(`${pkg}/`));
        out[pkg] = { median, max: top?.tests ?? 0, file: top?.file ?? '' };
    }
    return out;
};
// One planned tree: the base plus every file the spec creates (tests, modules, helpers) at its target path.
// A snippet for an existing file may be a fragment, so only `(new)` files replace or join the tree.
const plannedFiles = snippets.filter((s) => s.isNew && /\.(?:ts|tsx)$/.test(s.path));
const newTests = plannedFiles.filter((s) => /\.test\.tsx?$/.test(s.path));
if (guard?.reach && newTests.length) {
    try {
        const { graph, budget } = guard.reach;
        const { analyze, PACKAGES } = await import(pathToFileURL(join(resolve(root), graph)).href);
        const ceilings = JSON.parse(readFileSync(join(root, budget), 'utf8')).packages;
        const base = {};
        for (const pkg of PACKAGES) {
            if (!existsSync(join(root, pkg))) continue;
            for (const full of walkSources(join(root, pkg), [], REACH_SKIP_DIRS)) base[rootRel(relative(root, full))] = readFileSync(full, 'utf8');
        }
        const planned = { ...base };
        for (const sn of plannedFiles) planned[sn.path] = sn.text;
        const before = reachOf(analyze, base);
        const after = reachOf(analyze, planned);
        for (const [pkg, now] of Object.entries(after)) {
            for (const stat of ['max', 'median']) {
                const cap = ceilings?.[pkg]?.[stat];
                if (cap === undefined || now[stat] <= cap) continue;
                if ((before[pkg]?.[stat] ?? 0) > cap)
                    unverified.push(`unverified: ${pkg} reach ${stat} is already over its ceiling (${cap}) before this spec — the reviewer checks it`);
                else err(newTests[0].step + 1, `new test \`${newTests[0].path}\` raises ${pkg} reach ${stat} to ${now[stat]} (ceiling ${cap}) via \`${now.file}\``);
            }
        }
    } catch (e) {
        err(newTests[0].step + 1, `reach check could not run: ${e.message}`);
    }
}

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
