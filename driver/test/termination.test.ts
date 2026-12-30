import { describe, expect, it } from 'vitest';
import {
    adoptedVerdictOf,
    infraLossOf,
    killEndsGroup,
    killRecordsOf,
    reportFinalized,
    reportVerdictOf,
    type EndEvidence,
    settleEnd,
    sourceMovedDecides,
    type TerminationEvidence,
} from '../src/termination.js';
import { finalReportOf, SUPERVISOR_REPORT_PREFIX } from '../src/supervisor-contract.js';

const NONE: TerminationEvidence = {
    killedByDriver: false,
    timedOut: false,
    reported: false,
    vanished: null,
    unfinalized: null,
};
const VANISHED = 'the runner container was removed before it exited (exit 137)';
const UNFINALIZED = 'the task supervisor ended before it finalized the run (exit 70)';

describe('infraLossOf', () => {
    it('never calls a run the driver killed itself a loss, whatever else was lost', () => {
        expect(infraLossOf({ ...NONE, killedByDriver: true, vanished: VANISHED, unfinalized: UNFINALIZED })).toBeNull();
    });

    it('never calls a run its budget ended a loss', () => {
        expect(infraLossOf({ ...NONE, timedOut: true, vanished: VANISHED, unfinalized: UNFINALIZED })).toBeNull();
    });

    it('names a runner the platform took away before a supervisor that never finalized, report or not', () => {
        expect(infraLossOf({ ...NONE, vanished: VANISHED, unfinalized: UNFINALIZED })).toBe(VANISHED);
        expect(infraLossOf({ ...NONE, reported: true, vanished: VANISHED })).toBe(VANISHED);
    });

    it('takes a supervisor that reported as finalized, whatever its exit after', () => {
        expect(infraLossOf({ ...NONE, reported: true, unfinalized: UNFINALIZED })).toBeNull();
    });

    it('falls back to the unfinalized supervisor, and to no loss at all', () => {
        expect(infraLossOf({ ...NONE, unfinalized: UNFINALIZED })).toBe(UNFINALIZED);
        expect(infraLossOf(NONE)).toBeNull();
    });
});

describe('the recorded kill reasons', () => {
    it('reads only the closed set of reasons off a mark map', () => {
        expect(
            killRecordsOf({
                'factory.kill.timeout': '',
                'factory.kill.cache_lost': 'three turns without a cache hit',
                'factory.kill.stopped': 'x',
                'factory.lease': 'irrelevant',
            })
        ).toEqual([
            { reason: 'timeout', detail: '' },
            { reason: 'cache_lost', detail: 'three turns without a cache hit' },
        ]);
        expect(killRecordsOf(undefined)).toEqual([]);
    });

    it('takes the hard-kill reasons as the end of the whole group, a full spool as a supervised stop', () => {
        expect(killEndsGroup('timeout')).toBe(true);
        expect(killEndsGroup('cache_lost')).toBe(true);
        expect(killEndsGroup('artifact_spool_full')).toBe(false);
        // A yielded source rode a supervised stop too: a hard kill's reason would read as "no loss".
        expect(killEndsGroup('source_moved')).toBe(false);
    });

    it('turns every recorded reason into its outcome field, so the ledger ranks them as it ranks a live run', () => {
        expect(adoptedVerdictOf([])).toEqual({});
        expect(
            adoptedVerdictOf([
                { reason: 'cache_lost', detail: 'collapsed' },
                { reason: 'timeout', detail: '' },
                { reason: 'artifact_spool_full', detail: '2000000000 bytes' },
            ])
        ).toEqual({ timedOut: true, cacheLost: 'collapsed', artifactSpoolFull: '2000000000 bytes' });
        // An empty detail still says the reason stood.
        expect(adoptedVerdictOf([{ reason: 'cache_lost', detail: '' }]).cacheLost).toBeTruthy();
        expect(adoptedVerdictOf([{ reason: 'artifact_spool_full', detail: '' }]).artifactSpoolFull).toBeTruthy();
    });
});

describe('the final report a supervisor logs (#824)', () => {
    const line = (report: Record<string, unknown>) => `${SUPERVISOR_REPORT_PREFIX}${JSON.stringify(report)}`;
    const COMPLETED = { outcome: 'completed', cause: null, agentExit: 0, agentEnd: 'exit', drained: true };

    it('reads the last report line of the log, and nothing from a log without one', () => {
        const log = ['serving', line({ ...COMPLETED, agentExit: 1 }), 'more', line(COMPLETED), ''].join('\n');
        expect(finalReportOf(log)).toEqual(COMPLETED);
        expect(finalReportOf('serving\nno report\n')).toBeNull();
    });

    it('reads a malformed report as none', () => {
        expect(finalReportOf(`${SUPERVISOR_REPORT_PREFIX}{not json`)).toBeNull();
        expect(finalReportOf(line({ outcome: 'completed' }))).toBeNull();
    });

    it('takes a report as finalization unless its agent was never launched', () => {
        expect(reportFinalized(null)).toBe(false);
        expect(reportFinalized(COMPLETED)).toBe(true);
        expect(reportFinalized({ ...COMPLETED, outcome: 'lost', cause: 'driver_lost', agentEnd: 'unlaunched' })).toBe(
            false
        );
        expect(
            reportFinalized({ ...COMPLETED, outcome: 'lost', cause: 'lost', agentExit: null, agentEnd: 'lost' })
        ).toBe(false);
    });

    it('turns a budget and a full spool the supervisor raised itself into their outcome fields', () => {
        expect(reportVerdictOf(null)).toEqual({});
        expect(reportVerdictOf(COMPLETED)).toEqual({});
        expect(reportVerdictOf({ ...COMPLETED, outcome: 'timed_out', cause: 'timeout' })).toEqual({ timedOut: true });
        expect(reportVerdictOf({ ...COMPLETED, outcome: 'failed', cause: 'artifact_spool_full' })).toEqual({
            artifactSpoolFull: 'the supervisor reported the spool full',
        });
    });
});

describe('settleEnd', () => {
    const REPORT = {
        outcome: null,
        cause: null,
        agentExit: 0,
        agentEnd: 'exited',
        drained: true,
    };
    const END: EndEvidence = {
        kills: [],
        driverKilledHard: false,
        budgetEnded: false,
        report: null,
        vanished: null,
        unfinalized: null,
    };

    describe('a subtask that yielded its source (the source_moved mark)', () => {
        const MOVED = [{ reason: 'source_moved' as const, detail: 'the source volume moved from under the subtask' }];

        it('a driver lost after the mark: the adopting one interrupts, although the run exited 0 and reported', () => {
            const settled = settleEnd({ ...END, kills: MOVED, report: REPORT });
            expect(settled.infraLoss).toEqual(expect.stringContaining('source'));
            expect(settled.infraNodeLoss).toBe(true);
            expect(settled.timedOut).toBe(false);
            expect(settled.fields).toEqual({});
        });

        it('is a loss whatever the exit code and the report say, or when there is no report', () => {
            const failed = { ...REPORT, outcome: 'failed', cause: 'agent_exit', agentExit: 1 };
            expect(settleEnd({ ...END, kills: MOVED, report: failed }).infraLoss).not.toBeNull();
            expect(settleEnd({ ...END, kills: MOVED }).infraNodeLoss).toBe(true);
        });

        it('one order for both places: a stop, then the run budget, then the yield', () => {
            expect(sourceMovedDecides({ stopped: false, timedOut: false })).toBe(true);
            expect(sourceMovedDecides({ stopped: false, timedOut: true })).toBe(false);
            expect(sourceMovedDecides({ stopped: true, timedOut: false })).toBe(false);
            expect(sourceMovedDecides({ stopped: true, timedOut: true })).toBe(false);
        });

        it('an adopted run the budget ended (its exit 124 or report) is a timeout, whatever the mark says', () => {
            expect(settleEnd({ ...END, kills: MOVED, budgetEnded: true })).toMatchObject({
                timedOut: true,
                infraLoss: null,
            });
            const timedOut = { ...REPORT, outcome: 'timed_out', agentExit: 124 };
            expect(settleEnd({ ...END, kills: MOVED, report: timedOut })).toMatchObject({
                timedOut: true,
                infraLoss: null,
            });
        });

        it('a run budget that ran out still wins', () => {
            const settled = settleEnd({ ...END, kills: [...MOVED, { reason: 'timeout', detail: '' }] });
            expect(settled.timedOut).toBe(true);
            expect(settled.infraLoss).toBeNull();
        });
    });

    it('is no loss for a run that ended clean, and carries no verdict fields', () => {
        expect(settleEnd(END)).toEqual({ timedOut: false, infraLoss: null, fields: {} });
    });

    it('takes a finalized report as the supervisor finalizing, whatever its exit after', () => {
        expect(settleEnd({ ...END, report: REPORT, unfinalized: UNFINALIZED }).infraLoss).toBeNull();
    });

    it('takes a report that finalized nothing as none: the supervisor lost is a loss, attached or adopted alike', () => {
        const unlaunched = { ...REPORT, agentEnd: 'unlaunched' };
        expect(settleEnd({ ...END, report: unlaunched, unfinalized: UNFINALIZED }).infraLoss).toBe(UNFINALIZED);
        expect(settleEnd({ ...END, unfinalized: UNFINALIZED }).infraLoss).toBe(UNFINALIZED);
    });

    it('takes a report of a lost agent as none: the loss stands, attached, vanished or adopted alike', () => {
        const lost = { ...REPORT, outcome: 'lost', agentExit: null, agentEnd: 'lost' };
        expect(settleEnd({ ...END, report: lost, unfinalized: UNFINALIZED }).infraLoss).toBe(UNFINALIZED);
        expect(settleEnd({ ...END, report: lost, vanished: VANISHED }).infraLoss).toBe(VANISHED);
    });

    it('takes a finalized SIGTERM kill nobody on the driver side recorded as an interruption, never a failure', () => {
        const evicted = { ...REPORT, outcome: 'failed', cause: 'agent_killed', agentExit: 143 };
        expect(settleEnd({ ...END, report: evicted }).infraLoss).toMatch(/SIGTERM/);
        // an OOM kill (137), a driver kill, a recorded reason or the budget each stay a verdict
        expect(settleEnd({ ...END, report: { ...evicted, agentExit: 137 } }).infraLoss).toBeNull();
        expect(settleEnd({ ...END, report: evicted, driverKilledHard: true }).infraLoss).toBeNull();
        expect(
            settleEnd({ ...END, report: evicted, kills: [{ reason: 'cache_lost', detail: '' }] }).infraLoss
        ).toBeNull();
        expect(settleEnd({ ...END, report: evicted, budgetEnded: true }).infraLoss).toBeNull();
        expect(settleEnd({ ...END, report: { ...evicted, outcome: 'cancelled' } }).infraLoss).toBeNull();
    });

    it('takes a report of a lost agent as a loss on its own: the supervisor may log it and exit 0', () => {
        const lost = { ...REPORT, outcome: 'lost', agentExit: null, agentEnd: 'lost' };
        expect(settleEnd({ ...END, report: lost }).infraLoss).toMatch(/lost the agent/);
        expect(settleEnd({ ...END, report: lost, driverKilledHard: true }).infraLoss).toBeNull();
        expect(settleEnd({ ...END, report: lost, budgetEnded: true }).infraLoss).toBeNull();
    });

    it('takes a runner taken away under the run as a loss, whatever its supervisor reported on the way down', () => {
        expect(settleEnd({ ...END, vanished: VANISHED }).infraLoss).toBe(VANISHED);
        expect(settleEnd({ ...END, report: REPORT, vanished: VANISHED }).infraLoss).toBe(VANISHED);
        expect(settleEnd({ ...END, report: { ...REPORT, agentEnd: 'unlaunched' }, vanished: VANISHED }).infraLoss).toBe(
            VANISHED
        );
    });

    it('reads the budget off the report, a timeout record or the executor, and it is never a loss', () => {
        const timedOut = { ...REPORT, outcome: 'timed_out' };
        expect(settleEnd({ ...END, report: timedOut, vanished: VANISHED })).toMatchObject({
            timedOut: true,
            infraLoss: null,
            fields: { timedOut: true },
        });
        const kills = [{ reason: 'timeout' as const, detail: '' }];
        expect(settleEnd({ ...END, kills, unfinalized: UNFINALIZED })).toMatchObject({
            timedOut: true,
            infraLoss: null,
        });
        expect(settleEnd({ ...END, budgetEnded: true, unfinalized: UNFINALIZED })).toMatchObject({
            timedOut: true,
            infraLoss: null,
        });
    });

    it('never calls a run the driver killed a loss: its own hard kill, or a recorded reason that ends the group', () => {
        expect(settleEnd({ ...END, driverKilledHard: true, vanished: VANISHED }).infraLoss).toBeNull();
        const cache = [{ reason: 'cache_lost' as const, detail: 'cold' }];
        expect(settleEnd({ ...END, kills: cache, unfinalized: UNFINALIZED })).toMatchObject({
            infraLoss: null,
            fields: { cacheLost: 'cold' },
        });
    });

    it('lets a full spool ride a supervised stop: the supervisor still decides how the run ended', () => {
        const spool = [{ reason: 'artifact_spool_full' as const, detail: '' }];
        expect(settleEnd({ ...END, kills: spool, unfinalized: UNFINALIZED })).toMatchObject({
            infraLoss: UNFINALIZED,
            fields: { artifactSpoolFull: 'the spool cap was reached' },
        });
    });

    describe('which losses are the platform taking the node', () => {
        it('flags a runner the executor saw vanish', () => {
            expect(settleEnd({ ...END, vanished: VANISHED })).toMatchObject({
                infraLoss: VANISHED,
                infraNodeLoss: true,
            });
        });

        it('flags a vanished runner whatever its supervisor logged on the way down', () => {
            expect(settleEnd({ ...END, report: REPORT, vanished: VANISHED }).infraNodeLoss).toBe(true);
        });

        it('flags the platform SIGTERM: exit 143 reported with no driver kill record is an eviction, drain or spot reclaim', () => {
            expect(
                settleEnd({
                    ...END,
                    report: { ...REPORT, outcome: 'failed', cause: 'agent_killed', agentExit: 143 },
                })
            ).toMatchObject({ infraLoss: expect.stringMatching(/platform terminated/), infraNodeLoss: true });
        });

        it('flags a supervisor that never finalized only when the pod read says its runner was taken away', () => {
            expect(settleEnd({ ...END, unfinalized: UNFINALIZED, vanished: VANISHED })).toMatchObject({
                infraLoss: VANISHED,
                infraNodeLoss: true,
            });
        });

        it.each([
            [
                'a supervisor that never finalized, its pod read confirming nothing',
                { ...END, unfinalized: UNFINALIZED },
            ],
            [
                'a SIGTERM the driver recorded itself',
                {
                    ...END,
                    kills: [{ reason: 'timeout' as const, detail: '' }],
                    report: { ...REPORT, outcome: 'failed', cause: 'agent_killed', agentExit: 143 },
                },
            ],
            ['an agent the supervisor lost', { ...END, report: { ...REPORT, agentEnd: 'lost' } }],
            ['a runner the driver hard-killed', { ...END, driverKilledHard: true, vanished: VANISHED }],
            ['a run its budget ended', { ...END, budgetEnded: true, vanished: VANISHED }],
        ])('never flags %s', (_name, evidence) => {
            expect(settleEnd(evidence as EndEvidence).infraNodeLoss).toBeUndefined();
        });
    });
});
