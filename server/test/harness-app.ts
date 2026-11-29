import { buildApp } from '../src/app.js';
import { type BuildWithAuthArgs, type HarnessOptions, buildWithAuthOver, harnessOver } from './helpers-harness.js';

/**
 * The whole-app builders: only the named whole-app smoke suites (`area-reach.offline.test.ts` pins the list) import this module, because it
 * is the one that loads `app.ts`. Every other suite drives `helpers-harness-area.ts` over the areas it names.
 */
export const harness = (options?: HarnessOptions) => harnessOver(buildApp, options);

export const buildWithAuth = (...args: BuildWithAuthArgs) => buildWithAuthOver(buildApp, ...args);
