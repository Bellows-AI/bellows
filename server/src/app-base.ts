import Fastify from 'fastify';
import type { FastifyBaseLogger, FastifyInstance, FastifyServerOptions } from 'fastify';
import type { AppDeps } from './app.js';
import { registerAuth } from './auth/plugin.js';
import { registerRequestRateLimit, trustProxyOf } from './auth/request-limits.js';
import { UNMATCHED_ROUTE } from './log.js';
import { registerRouteSpanHook } from './otel-scrub.js';
import { registerPostHogFunnel } from './posthog-funnel.js';
import { errorHandler } from './error-handler.js';

const MS_PER_SECOND = 1000;

/** What the cross-cutting stack reads from `AppDeps`: everything before the first route. */
export type BaseAppDeps = Pick<
    AppDeps,
    | 'config'
    | 'auth'
    | 'orgOfLease'
    | 'orgOfIngest'
    | 'taskCallerOf'
    | 'orgOfJob'
    | 'orgOfReclaim'
    | 'driverCredentials'
    | 'oauth'
    | 'metrics'
    | 'logger'
    | 'now'
> & { loggerInstance?: FastifyBaseLogger | undefined };

declare module 'fastify' {
    interface FastifyRequest {
        /** Aborted when the app begins to close: a long-poll answers its timeout-shaped result at once. */
        readonly closing: AbortSignal;
    }
}

/** Fastify takes a logger instance or logger options, never both. */
const loggingOf = (
    instance: FastifyBaseLogger | undefined,
    options: NonNullable<FastifyServerOptions['logger']>
): Pick<FastifyServerOptions, 'logger' | 'loggerInstance'> =>
    instance ? { loggerInstance: instance } : { logger: options };

// Set as a response header rather than a <meta> tag so dev can allow the Vite HMR
// websocket without a different index.html.
export function csp(dev: boolean): string {
    const connect = dev ? "'self' ws:" : "'self'";
    return [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        `connect-src ${connect}`,
        // avatars.githubusercontent.com is where GitHub serves the profile pictures the user menu
        // and settings page render. One pinned host, never a wildcard. blob: is the composer chip's
        // thumbnail of a chosen file (an object URL); images only, never scripts.
        "img-src 'self' data: blob: https://avatars.githubusercontent.com",
        "font-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        // Nothing embeds the SPA; the consent screen must never be framed.
        "frame-ancestors 'none'",
    ].join('; ');
}

/**
 * The stack every route sits behind — error handler, close signal, security headers, span hook, request metric and
 * the auth wall with its rate limit — and no route. `buildApp` and the per-area test harness both start here, so the
 * harness cannot drift from production wiring.
 */
export async function createBaseApp({
    config,
    auth,
    orgOfLease,
    orgOfIngest,
    taskCallerOf,
    orgOfJob,
    orgOfReclaim,
    driverCredentials,
    oauth,
    metrics,
    loggerInstance,
    logger = false,
    now = Date.now,
}: BaseAppDeps): Promise<FastifyInstance> {
    const app = Fastify({ ...loggingOf(loggerInstance, logger), trustProxy: trustProxyOf(config.trustedProxies) });
    app.setErrorHandler(errorHandler);

    // Aborted the moment `app.close()` begins, before it waits for the open requests: the long-polls (settle, batch
    // settle, the MCP waits) read it as `request.closing` and answer at once instead of holding the close up to
    // their timeout (docs/architecture.md).
    const closing = new AbortController();
    app.decorateRequest('closing', { getter: () => closing.signal });
    app.addHook('preClose', async () => closing.abort());

    const header = csp(config.webRoot === null);
    app.addHook('onSend', async (_request, reply) => {
        reply.header('Content-Security-Policy', header);
        reply.header('X-Frame-Options', 'DENY');
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Referrer-Policy', 'no-referrer');
    });

    registerRouteSpanHook(app);

    // On the root instance, before any route: a hook inside an encapsulated plugin would miss every
    // route registered beside it. The pattern is the label, so a raw id never becomes a series.
    if (metrics) {
        app.addHook('onResponse', async (request, reply) => {
            const route = request.is404 ? UNMATCHED_ROUTE : request.routeOptions.url;
            metrics.request(
                request.method,
                route ?? UNMATCHED_ROUTE,
                reply.statusCode,
                reply.elapsedTime / MS_PER_SECOND
            );
        });
    }

    if (config.posthog) registerPostHogFunnel(app, config.posthog);

    // Before every route, so nothing can be registered ahead of the wall by accident. Without a
    // store the property is still decorated, so `request.auth` reads the same everywhere rather than
    // being absent in one configuration and null in another.
    if (auth) {
        await registerAuth(app, {
            config,
            store: auth,
            orgOfLease,
            orgOfIngest,
            taskCallerOf,
            orgOfJob,
            orgOfReclaim,
            driverCredentials,
            oauth,
        });
        // After the auth hook, whose principal it counts.
        registerRequestRateLimit(app, { config, now });
    } else app.decorateRequest('auth', null);

    return app;
}
