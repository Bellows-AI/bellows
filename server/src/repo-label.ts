/**
 * The path-segment rules, applied where a name actually becomes a directory.
 *
 * These used to be `checkWorkspaceNames` in config.ts, run at boot against ORG_REPOS. That worked
 * while an operator typed the list; it cannot now, because the list comes from a GitHub App
 * installation and a name this rejects is one nobody here can rename. So the answer moved from "the
 * deployment will not boot" to "this one repository is refused, by name".
 *
 * Shared with the jobs route, which applies the same rules to the repo/executor labels a task is
 * queued with — the repo labels a view, the executor names the row the claim reads the run's
 * configuration from, and a name that cannot be a directory cannot be a checkout or an executor
 * either.
 */
export function badSegment(label: string, value: string): string | null {
    if (!value) return `${label} is empty`;
    if (/[/\\]/.test(value)) return `${label} contains a path separator`;
    // A leading '-' is read by git as an option rather than a path; '.' and '..' are not names.
    if (/^[-.]/.test(value)) return `${label} starts with "-" or "."`;
    return null;
}

export const REPO_SEGMENT_LIMIT = 100;

/**
 * The `owner/name` repo label rule, shared by everything that accepts one: the task queue (both
 * writing it and filtering the list by it) and any view that narrows to a repository. Shape only
 * — never validated against the member's configured rows, which come and go with a PUT.
 */
export function repoReason(value: string): string | null {
    const parts = value.split('/');
    if (parts.length !== 2) return 'repo must be owner/name';
    for (const [label, part] of [
        ['owner', parts[0]!],
        ['name', parts[1]!],
    ] as const) {
        if (part.length > REPO_SEGMENT_LIMIT) return `${label} exceeds ${REPO_SEGMENT_LIMIT} characters`;
        const reason = badSegment(label, part);
        if (reason) return reason;
    }
    return null;
}
