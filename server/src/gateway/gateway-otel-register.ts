import { startOtel } from '../otel.js';
import { gatewayOtelEnv } from './gateway-config.js';

/** Imported first by `index.ts`, as the board's: instrumentation patches a module only if it starts before it loads. */
export const otel = startOtel(gatewayOtelEnv(process.env));
