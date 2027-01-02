import { setImmediate as realSetImmediate } from 'node:timers';
import { afterEach } from 'vitest';

/**
 * Lets a worker read its messages between tests. A worker sends `onTaskUpdate` to the main process and starts a
 * 60 s timer (vitest 3.2's birpc default, not configurable) in its own event loop. A test that runs synchronously
 * (`execFileSync`, `spawnSync`, a busy loop) never returns to that loop, and awaiting a finished synchronous test
 * only drains microtasks, so the main process's answer sits unread in the pipe. Once the worker has gone 60 s
 * without a turn, the expired timers run before the pending messages are read and every outstanding call reports
 * `[vitest-worker]: Timeout calling "onTaskUpdate"`: the tests passed and the run still exits 1. One turn through
 * `setImmediate` after each test reads the answers and keeps the window to a single test.
 *
 * The real `setImmediate`, imported from `node:timers`: fake timers replace the global one and would never fire it.
 * Two causes, one fix each. This file covers a run of short synchronous tests. It cannot cover a single test that
 * blocks the worker for 60 s on its own, as no hook runs while the loop is stopped: that test must wait for its work
 * without blocking (an async child process, a search that yields between steps). The one found, a call of
 * `spec-evidence.mjs` `main` running its checks through `spawnSync` (about 36 s on a fast machine, 62 s in one CI
 * run), now awaits them; a new slow synchronous test brings the error back. Every project and the db config load this (`vitest.config.ts`, `vitest.db.config.ts`;
 * `core/test/vitest-yield.test.ts`).
 */
afterEach(() => new Promise<void>((resolve) => realSetImmediate(resolve)));
