import type { Sql } from 'postgres';
import type { AppConfig } from '../../config.js';
import { createPostgresStore } from '../../telemetry/store.js';

/**
 * The ingest route's write side exists whenever there is somewhere to put an export — which is always, unless
 * telemetry is switched off outright.
 */
export const telemetryStore = (config: AppConfig, sql: Sql) =>
    config.telemetrySource === 'postgres' ? createPostgresStore({ sql }) : undefined;
