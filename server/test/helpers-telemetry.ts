import { readFileSync } from 'node:fs';
import type { JobRun, TelemetryInput } from '@factory-ai/core/contract';
import { rollupsFromFacts } from '@factory-ai/core/usage';
import type { TaskFacts, TelemetryClient, TelemetryFetch, TelemetryHealth } from '../src/telemetry/client.js';
import { emptyUsageFacts, factsForTask, taskOfJob } from '../src/db/usage-facts.js';
import type { UsageFacts } from '../src/db/usage-facts.js';
import { parseFixtureFetch } from '../src/telemetry/fixture-client.js';

const TELEMETRY_FIXTURE = new URL('../../core/test/fixtures/telemetry-usage.json', import.meta.url);

/** The committed synthetic fixture as one fetch (facts, derived session rollups, runs). A fresh copy per call. */
export function sampleFetch(): TelemetryFetch {
    return structuredClone(parseFixtureFetch(readFileSync(TELEMETRY_FIXTURE, 'utf8')));
}

export interface TelemetryStubOptions {
    /** The session rollups; when given without `facts` the usage facts are empty (no token figures). */
    rollups?: () => Promise<TelemetryInput>;
    /** The usage facts the token figures reduce from; default: the committed synthetic fixture. */
    facts?: () => UsageFacts;
    /** The run rows one fetch returns beside the rollups; empty unless a test feeds some. */
    runs?: () => JobRun[];
    health?: () => Promise<TelemetryHealth>;
    /** The facts the run-activity read answers with, whole-org; narrowed to the job's task like the real read. Default: none. */
    taskFacts?: () => UsageFacts;
}

export interface TelemetryStub extends TelemetryClient {
    rollupCalls: number;
    healthCalls: number;
    /** The inputs the run-activity read was asked for, in order. */
    activityCalls: { jobId: string; rootJobId: string; edits?: boolean }[];
}

export function stubTelemetryClient(options: TelemetryStubOptions = {}): TelemetryStub {
    const stub: TelemetryStub = {
        rollupCalls: 0,
        healthCalls: 0,
        activityCalls: [],
        async fetchRollups() {
            stub.rollupCalls += 1;
            // The stub mirrors the real shape: ONE fetch returns both lists, and every range
            // and scope is served from re-aggregating them.
            const sample = sampleFetch();
            const facts = options.facts ? options.facts() : options.rollups ? emptyUsageFacts('stub') : sample.facts;
            return {
                input: options.rollups ? await options.rollups() : rollupsFromFacts(facts),
                runs: options.runs ? options.runs() : [],
                facts,
            };
        },
        async fetchTaskFacts(input): Promise<TaskFacts> {
            stub.activityCalls.push(input);
            const facts = options.taskFacts ? options.taskFacts() : emptyUsageFacts('stub');
            const taskId = taskOfJob(facts.board, input.jobId) ?? input.rootJobId;
            return { taskId, facts: factsForTask(facts, taskId) };
        },
        async health() {
            stub.healthCalls += 1;
            if (options.health) return options.health();
            return { status: 'ok', reason: null };
        },
    };
    return stub;
}
