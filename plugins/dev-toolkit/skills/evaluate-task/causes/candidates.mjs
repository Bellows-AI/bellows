#!/usr/bin/env node
// Lists the interventions of one evidence document (evidence/schema.v1.json) a judge must classify,
// each with a stable ref and deterministic hints. A hint is a rule that needs no judgment; it is not a label.
// Usage: node candidates.mjs <evidence.json>   (exit 2 on unreadable input)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SCHEMA_VERSION = 1;
const INTERVENTION_EVENTS = new Set(['follow_up', 'retry', 'rerun', 'question_answered', 'stop', 'review_comment']);
const RERUN_EVENTS = new Set(['follow_up', 'retry', 'rerun']);

const hint = (field, value, rule) => ({ field, value, rule });
const runIdOf = (pointers) => {
    const m = pointers.map((p) => /^run:([^/]+)/.exec(p)).find(Boolean);
    return m ? m[1] : null;
};

/** The hints for a follow-up, retry or rerun: the run before it failed for the platform or only a gate. */
const rerunHints = (run, previous) => {
    if (!run || !previous) return [];
    if (previous.failure.class === 'infrastructure') {
        return [hint('cause', 'environment', 'after_infrastructure_failure')];
    }
    if (previous.failure.class === 'gate' && run.newCommit.state === 'measured' && run.newCommit.value === false) {
        return [hint('cause', 'environment', 'gate_only_retry')];
    }
    return [];
};

/** The earliest commit event, or null when the document has none. */
const firstCommitAt = (doc) => {
    const times = doc.events.filter((e) => e.type === 'commit' && e.at).map((e) => Date.parse(e.at));
    return times.length ? Math.min(...times) : null;
};

/** An answer given before any commit: by the commit events when there are some, else by the runs' `newCommit`. */
const answeredBeforeFirstCommit = (doc, event) => {
    if (!event.at) return false;
    const commitAt = firstCommitAt(doc);
    if (commitAt !== null) return Date.parse(event.at) < commitAt;
    const idx = doc.runs.findIndex((r) => r.id === runIdOf(event.evidence));
    return idx >= 0 && doc.runs.slice(0, idx + 1).every((r) => r.newCommit.state === 'measured' && r.newCommit.value === false);
};

const eventHints = (doc, event) => {
    if (RERUN_EVENTS.has(event.type)) {
        const idx = doc.runs.findIndex((r) => r.id === runIdOf(event.evidence));
        return rerunHints(doc.runs[idx], doc.runs[idx - 1]);
    }
    if (event.type === 'question_answered' && answeredBeforeFirstCommit(doc, event)) {
        return [hint('kind', 'clarification', 'answered_before_first_commit')];
    }
    return [];
};

export const candidates = (doc) => {
    const list = doc.events
        .filter((e) => INTERVENTION_EVENTS.has(e.type))
        .map((e) => ({
            ref: `${e.type}@${e.evidence[0]}`,
            type: e.type,
            at: e.at,
            actor: e.actor,
            run: runIdOf(e.evidence),
            evidence: e.evidence,
            hints: eventHints(doc, e),
        }));
    if (doc.approvals.state === 'measured') {
        doc.approvals.value.forEach((a, i) => {
            list.push({
                ref: `approval@${a.evidence[0]}#${i}`,
                type: 'approval',
                at: a.since,
                actor: 'human',
                run: runIdOf(a.evidence),
                evidence: a.evidence,
                hints: [hint('cause', 'required_approval', 'workflow_approval')],
            });
        });
    }
    return { schemaVersion: SCHEMA_VERSION, source: doc.source, candidates: list };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    try {
        const file = process.argv[2];
        if (!file) throw new Error('usage: node candidates.mjs <evidence.json>');
        process.stdout.write(`${JSON.stringify(candidates(JSON.parse(readFileSync(file, 'utf8'))), null, 4)}\n`);
    } catch (err) {
        process.stderr.write(`${err.message}\n`);
        process.exit(2);
    }
}
