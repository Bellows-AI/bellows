import { describe, expect, it } from 'vitest';
import type { GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import { isRefusal, type GatewayRequest, type GatewayRouteDeps } from '../src/gateway/gateway-route.js';
import { bellowsRoute } from '../src/gateway/routes/bellows.js';
import { GATEWAY_TEST_ATTEMPT, GATEWAY_TEST_CONFIG } from './helpers-gateway.js';

const BOARD = 'http://board.test:8080';
const TOKEN = 'gwt_A';

const depsOf = (boardUrl: string | null) =>
    ({ config: { ...GATEWAY_TEST_CONFIG, boardUrl } }) as unknown as GatewayRouteDeps;
const requestOf = (over: Partial<GatewayRequest> = {}): GatewayRequest => ({
    method: 'POST',
    path: '/mcp',
    query: '',
    headers: {},
    gatewayToken: TOKEN,
    ...over,
});
const FREE = { ...GATEWAY_TEST_ATTEMPT, rootRepo: null };

describe('the bellows gateway route', () => {
    it('forwards POST /mcp to the board with the attempt token', async () => {
        const answer = await bellowsRoute.resolve(requestOf(), FREE, depsOf(BOARD));
        if (isRefusal(answer)) throw new Error('expected an upstream');
        expect(answer.url.href).toBe(`${BOARD}/api/mcp`);
        expect(answer.headers).toEqual({ authorization: 'Bearer gwt_A' });
    });

    it('refuses other paths, agents, reviews, read-only runs, subtasks and a missing board URL', async () => {
        const refusalOf = async (
            request: GatewayRequest,
            attempt: GatewayAttempt = FREE,
            boardUrl: string | null = BOARD
        ) => {
            const answer = await bellowsRoute.resolve(request, attempt, depsOf(boardUrl));
            if (!isRefusal(answer)) throw new Error('expected a refusal');
            return [answer.status, answer.code];
        };
        expect(await refusalOf(requestOf({ method: 'GET' }))).toEqual([404, 'NOT_FOUND']);
        expect(await refusalOf(requestOf({ path: '/mcp/x' }))).toEqual([404, 'NOT_FOUND']);
        expect(await refusalOf(requestOf({ query: 'x=1' }))).toEqual([404, 'NOT_FOUND']);
        expect(await refusalOf(requestOf(), { ...FREE, agent: true })).toEqual([403, 'FORBIDDEN']);
        expect(await refusalOf(requestOf(), { ...FREE, review: true })).toEqual([403, 'FORBIDDEN']);
        expect(await refusalOf(requestOf(), { ...FREE, readOnlyRun: true })).toEqual([403, 'FORBIDDEN']);
        expect(await refusalOf(requestOf(), { ...FREE, subtask: true, readOnlyRun: true })).toEqual([403, 'FORBIDDEN']);
        expect(
            await refusalOf(requestOf(), { ...FREE, rootRepo: 'acme/web', subtask: true, readOnlyRun: true })
        ).toEqual([403, 'FORBIDDEN']);
        expect(await refusalOf(requestOf(), FREE, null)).toEqual([409, 'NO_BOARD_URL']);
    });

    it('admits a task that has a repository, as one that starts subtasks', async () => {
        const answer = await bellowsRoute.resolve(requestOf(), { ...FREE, rootRepo: 'acme/web' }, depsOf(BOARD));
        expect(isRefusal(answer)).toBe(false);
    });

    it('off admits a coordinator: the setting is judged at the calls it covers', async () => {
        const answer = await bellowsRoute.resolve(requestOf(), { ...FREE, delegation: false }, depsOf(BOARD));
        expect(isRefusal(answer)).toBe(false);
    });

    it('lets the other refusals come first, with their own code', async () => {
        const answer = await bellowsRoute.resolve(
            requestOf(),
            { ...FREE, review: true, delegation: false },
            depsOf(BOARD)
        );
        if (!isRefusal(answer)) throw new Error('expected a refusal');
        expect(answer.code).toBe('FORBIDDEN');
    });
});
