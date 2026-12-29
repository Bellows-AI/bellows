import type { BoardJob } from '../../src/board/board.js';

const ROOT = '55555555-5555-4555-8555-555555555555';

/** A claim of a read-only thread: a first one, with no recorded commit, unless named otherwise. */
export const readOnlyClaim = (over: Partial<BoardJob> = {}): BoardJob =>
    ({
        id: ROOT,
        rootJobId: ROOT,
        command: 'look',
        rootCommand: 'look',
        attempts: 1,
        maxAttempts: 3,
        lastAttempt: false,
        claimSeq: 1,
        leaseToken: '22222222-2222-4222-8222-222222222222',
        leaseExpiresAt: '2026-08-29T12:05:00.000Z',
        executorType: 'claude-code',
        executorRefusal: null,
        providerKeyFromConnection: false,
        planRefusal: null,
        skillRefusal: null,
        masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
        resumeSessionId: null,
        followUp: false,
        ownSession: false,
        continuesInterrupted: false,
        userId: '44444444-4444-4444-8444-444444444444',
        workspacePath: 'bellows/44444444-4444-4444-8444-444444444444',
        repo: 'acme/widgets',
        env: {},
        access: 'read',
        publish: false,
        ...over,
    }) as BoardJob;
