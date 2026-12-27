import type { FastifyInstance } from 'fastify';

const HTTP_NOT_FOUND = 404;

/** Serves the built SPA. A path no file and no route answers is a page of the SPA, except under the API prefixes. */
export async function registerWebRoot(app: FastifyInstance, root: string): Promise<void> {
    const { default: fastifyStatic } = await import('@fastify/static');
    await app.register(fastifyStatic, { root });
    app.setNotFoundHandler(async (request, reply) => {
        if (request.url.startsWith('/api/') || request.url.startsWith('/.well-known/'))
            return reply.code(HTTP_NOT_FOUND).send({ error: 'Not found' });
        return reply.sendFile('index.html');
    });
}
