import { useEffect, useState } from 'react';
import type { TaskUsage, Tokens, UsageBlock } from '@factory-ai/core/usage';
import type { Job } from './useJobs.js';
import { request } from './request.js';

/** The four token types the board reports apart; `null` is a type never measured, never zero. */
export type TokenTypes = Tokens;

/**
 * One bucket of a run's span, as `GET /api/jobs/:id/activity` answers it: the tokens the run
 * processed, by type, and the edit decisions it made inside the bucket (null: none measured).
 * Copied from the route's payload, the same rule every client-side row shape follows.
 */
export interface JobActivityBucket {
    start: string;
    tokens: TokenTypes;
    edits: number | null;
}

/** A gate execution's outcome; `unknown` is a transcript call whose result proved nothing. */
export type GateOutcomeKey =
    | 'passed'
    | 'failed'
    | 'setup_failed'
    | 'not_started'
    | 'incomplete'
    | 'running'
    | 'unknown';
export type GateOutcomeCounts = Record<GateOutcomeKey, number>;

/** Null: nothing was recorded, so nothing is claimed. `partial`: some figure is missing or unconfirmed. */
export type ActivityCoverage = 'complete' | 'partial' | null;

/** The gate half of the activity answer (issue 983), copied from the route's payload. */
export interface GateActivity {
    coverage: ActivityCoverage;
    /** Null when nothing was recorded - never a zero. */
    executions: number | null;
    byOutcome: GateOutcomeCounts | null;
    /** Null when no execution carried both its times. */
    measuredMs: number | null;
    measuredCount: number;
    unmeasuredCount: number;
    reused: { jobId: string; gate: string; executionId: string; finishedAt: string | null; reason: string }[];
    /** Gate calls the transcript shows that no board record covers. */
    observed: { executions: number; byOutcome: GateOutcomeCounts } | null;
}

export interface PrOperation {
    jobId: string;
    operationId: string | null;
    kind: 'created' | 'reused' | 'agent_created' | 'unknown';
    repo: string;
    number: number;
    url: string;
}

/** The PR half of the activity answer: operations and the distinct PRs they touched are different counts. */
export interface PrActivity {
    coverage: ActivityCoverage;
    counts: { operations: number; distinct: number } | null;
    operations: PrOperation[];
    distinct: { repo: string; number: number; url: string }[];
}

/** The activity route's whole answer, for one run and the canonical task (reviews included) it belongs to. */
export interface JobActivity {
    jobId: string;
    sessionId: string | null;
    from: string | null;
    to: string | null;
    bucketMs: number | null;
    buckets: JobActivityBucket[];
    /** This run; `state` is `unmeasured` when it reported nothing - never a zero total. */
    usage: UsageBlock;
    /** The same payload from any run id of the task; null when no evidence names it. */
    task: TaskUsage | null;
    /** This run's gate and PR activity. */
    gates: GateActivity;
    prs: PrActivity;
    /** The same over every run of the task. */
    taskActivity: { gates: GateActivity; prs: PrActivity };
}

/** A run's activity answer, or the board's refusal to give one. An absent run is still loading. */
export type RunActivity = JobActivity | 'unavailable';

/** Every run of the thread's activity answer, by job id. */
export type ThreadActivity = Readonly<Record<string, RunActivity>>;

/** A run with no session — or one that never started — has nothing the route could chart. */
const hasTelemetryKey = (job: Job): boolean => job.sessionId !== null && job.startedAt !== null;

/**
 * Everything that makes a run's activity answer worth refetching: its session first reported,
 * its start, and its finish (`finishedAt` lands: the final fetch). Never a timer — a chart that
 * redraws itself every two seconds is noise, not information.
 */
const refetchKeyOf = (job: Job): string => [job.id, job.sessionId, job.startedAt, job.finishedAt].join('|');

/**
 * The thread's activity answer (issue 339, 530, 847, 983). ONE request, for the newest run with a
 * session: its answer carries the run's chart buckets and the canonical task, whose `runs[].usage`
 * is every other run's tokens (`taskStats` reads them there), so the board reads the task's usage
 * once per refetch instead of once per run. A thread with no such run reads `unavailable` without a
 * request. An HTTP refusal answers `unavailable` for every run - an unreadable answer is not "keep a
 * stale chart"; a network failure keeps the last answer. Answers are keyed by job id, and a changed
 * thread keeps its previous answer on screen until the new one lands.
 */
export function useThreadActivity(jobs: readonly Job[] | null): ThreadActivity {
    const [answers, setAnswers] = useState<ThreadActivity>({});
    const runs = (jobs ?? []).filter(hasTelemetryKey);
    const key = runs.map(refetchKeyOf).join(',');

    useEffect(() => {
        if (key === '') return;
        const controller = new AbortController();
        const newest = key.split(',').pop()!.split('|')[0]!;
        void request<JobActivity>(`/api/jobs/${newest}/activity`, { signal: controller.signal }).then((result) => {
            // Aborted mid-flight (the thread changed): the new fetch owns the state. A network failure
            // that is not an abort keeps the last answer; an HTTP answer that is not the activity is a refusal.
            if (result.aborted) return;
            if (!result.ok && result.status === undefined) return;
            const answer: RunActivity = result.ok ? result.value : 'unavailable';
            setAnswers((previous) => ({ ...previous, [newest]: answer }));
        });
        return () => controller.abort();
    }, [key]);

    // A refusal for the newest run is the refusal for the thread: no run reads "still loading" for ever.
    const newest = runs[runs.length - 1];
    const refused = newest !== undefined && answers[newest.id] === 'unavailable';
    // A run without telemetry is answered here, so the modal never reads it as "still loading".
    const unavailable = (jobs ?? []).filter((job) => refused || !hasTelemetryKey(job));
    return { ...answers, ...Object.fromEntries(unavailable.map((job) => [job.id, 'unavailable' as const])) };
}
