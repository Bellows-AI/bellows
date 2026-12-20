import { ERROR_CODES } from '@factory-ai/core/contract';
import { GATEWAY_ERROR, type GatewayRefusal, type GatewayRoute } from '../gateway-route.js';

const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

const refusal = (status: number, code: string, message: string): GatewayRefusal => ({
    refused: true,
    status,
    code,
    message,
});

/**
 * The board's MCP endpoint for a repository-free task (docs/gateway.md): `POST /mcp` only, carrying the attempt's own
 * gateway token, which the board resolves to the task principal (server/src/auth/task-caller.ts).
 */
export const bellowsRoute: GatewayRoute = {
    id: 'bellows',
    async resolve(request, attempt, deps) {
        if (attempt.rootRepo !== null) {
            return refusal(
                HTTP_FORBIDDEN,
                ERROR_CODES.FORBIDDEN,
                'The bellows route serves only a repository-free task.'
            );
        }
        const board = deps.config.boardUrl;
        if (board === null) {
            return refusal(
                HTTP_CONFLICT,
                GATEWAY_ERROR.noBoardUrl,
                'GATEWAY_BOARD_URL is not set: the gateway cannot reach the board.'
            );
        }
        if (request.method !== 'POST' || request.path !== '/mcp' || request.query !== '') {
            return refusal(HTTP_NOT_FOUND, ERROR_CODES.NOT_FOUND, 'The bellows route serves only POST /mcp.');
        }
        return { url: new URL(`${board}/api/mcp`), headers: { authorization: `Bearer ${request.gatewayToken}` } };
    },
};
