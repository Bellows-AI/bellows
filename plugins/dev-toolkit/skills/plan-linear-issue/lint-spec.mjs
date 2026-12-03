#!/usr/bin/env node
// Lint a plan-linear-issue spec (v1) so a literal executor can follow it without deciding anything.
//
//   node lint-spec.mjs <spec.md> <repo-root>
//
// Prints one `ERROR line N: …` / `WARN line N: …` per finding, then a summary line.
// Exit: 0 clean (warnings allowed), 1 errors found, 2 usage.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MARKER = '<!-- plan-linear-issue spec v1 -->';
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
        if (/\bnpm (run )?test(\s|$)|test:changed|test:jobs|test:k8s|\bvitest run\s*$|\bvitest run --project\b/.test(cmd))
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
lines.forEach((l, i) => {
    if (inCode[i] || /\(new\)/.test(l)) return;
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
        if (!src.includes(sym) && !src.includes(bare)) err(i + 1, `symbol \`${sym}\` not found in \`${p}\``);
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

for (const f of findings) console.log(f);
const errors = findings.filter((f) => f.startsWith('ERROR')).length;
console.log(`lint-spec: ${errors} error(s), ${findings.length - errors} warning(s)`);
process.exit(errors ? 1 : 0);
