import type { BoardJob } from '../../src/board/board.js';

/** The lease-holding job the board-client tests write against; `over` changes only what a test is about. */
export const boardJob = (over: { attempts?: number; claimSeq?: number } = {}): BoardJob => ({
    id: 'job-1',
    command: 'echo hi',
    rootCommand: 'echo hi',
    attempts: 1,
    maxAttempts: 3,
    lastAttempt: false,
    claimSeq: 1,
    leaseToken: 'token-1',
    ingestToken: '33333333-3333-4333-8333-333333333333',
    leaseExpiresAt: '2026-08-21T12:05:00.000Z',
    executorType: 'claude-code',
    executorRefusal: null,
    providerKeyFromConnection: false,
    planRefusal: null,
    skillRefusal: null,
    masterPrompt: null,
    resumeSessionId: null,
    followUp: false,
    ownSession: false,
    continuesInterrupted: false,
    userId: null,
    workspacePath: null,
    ...over,
});
