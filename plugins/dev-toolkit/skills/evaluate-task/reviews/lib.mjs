// Shared by collect, aggregate and the tests: the sources, classes and scales, and the label check.
export const SOURCES = ['codex', 'subagent', 'named_reviewer', 'github'];
export const CLASSES = [
    'spec_gap',
    'logic_error',
    'unconfirmed_read',
    'error_handling',
    'concurrency',
    'recovery',
    'executor_parity',
    'security',
    'test_gap',
    'test_isolation',
    'docs_drift',
    'convention',
    'duplication',
    'scope',
    'performance',
    'style',
    'unknown',
];
export const SEVERITIES = ['blocker', 'nit', 'unknown'];
export const OUTCOMES = ['fixed', 'rejected', 'deferred', 'unknown'];

/**
 * Problems with a judge's label set for one rounds document; empty when it is sound. Every finding
 * cites a round that exists and has words; every round with words is either `clean` or the round of
 * at least one finding, so a round the judge skipped is caught instead of read as clean.
 */
export const checkLabelSet = (labels, rounds) => {
    const problems = [];
    if (labels?.task !== rounds?.task) problems.push(`task ${JSON.stringify(labels?.task)} is not the rounds' ${JSON.stringify(rounds?.task)}`);
    const withText = new Map((rounds?.rounds ?? []).filter((r) => r.text !== null).map((r) => [r.ref, r]));
    const covered = new Set(labels?.clean ?? []);
    for (const ref of covered) if (!withText.has(ref)) problems.push(`clean round ${ref} is not a round with text`);
    (labels?.findings ?? []).forEach((f, i) => {
        const at = `finding ${i}`;
        if (!withText.has(f.round)) problems.push(`${at}: round ${f.round} is not a round with text`);
        else if (covered.has(f.round)) problems.push(`${at}: round ${f.round} is also listed clean`);
        if (!CLASSES.includes(f.class)) problems.push(`${at}: class ${f.class} is not in the taxonomy`);
        if (!SEVERITIES.includes(f.severity)) problems.push(`${at}: severity ${f.severity} is not known`);
        if (!OUTCOMES.includes(f.outcome)) problems.push(`${at}: outcome ${f.outcome} is not known`);
        if (!(f.confidence > 0 && f.confidence <= 1)) problems.push(`${at}: confidence ${f.confidence} is not in (0, 1]`);
        if (f.class !== 'unknown' && f.confidence < 0.4) problems.push(`${at}: confidence below 0.4 must be unknown`);
        if (typeof f.summary !== 'string' || f.summary.trim() === '') problems.push(`${at}: no summary`);
    });
    const found = new Set((labels?.findings ?? []).map((f) => f.round));
    for (const ref of withText.keys()) if (!covered.has(ref) && !found.has(ref)) problems.push(`round ${ref} has no finding and is not listed clean`);
    return problems;
};
