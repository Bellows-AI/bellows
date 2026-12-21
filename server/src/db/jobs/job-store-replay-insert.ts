import type { ReplayInsert } from './job-store-action-types.js';

/** The five replay column values of one root insert: an ordinary row's defaults when no replay is named. */
export function replayColumns(insert: ReplayInsert | undefined) {
    return {
        isReplay: insert !== undefined,
        of: insert?.of ?? null,
        overrides: insert?.overrides ?? {},
        startRevision: insert?.startRevision ?? null,
        startExact: insert?.startExact ?? null,
        gateFixRounds: insert?.gateFixRounds ?? null,
    };
}
