import { otel } from './gateway-otel-register.js';
import { beforeDeadline, closeOnSignal } from '../shutdown.js';
import { startGateway } from './gateway-main.js';
import { GATEWAY_ROUTES } from './gateway-routes.js';

const OTEL_FLUSH_MS = 3000;

const { close } = await startGateway({ routes: GATEWAY_ROUTES });
closeOnSignal(close, async () => {
    if (otel) await beforeDeadline(otel.shutdown(), Date.now() + OTEL_FLUSH_MS, 'flushing telemetry');
});
