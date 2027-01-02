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
 * Limit: one synchronous test that itself blocks the worker for more than 60 s still fails; no hook can help, as the
 * loop is not running. Every project and the db config load this (`vitest.config.ts`, `vitest.db.config.ts`;
 * `core/test/vitest-yield.test.ts`).
 */
afterEach(() => new Promise<void>((resolve) => realSetImmediate(resolve)));
