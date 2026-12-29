# Gateway connection routes

The gateway routes that carry Jira and Linear traffic for the attempt's bound connections. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |
| The Jira and Linear routes: `/jira/:connectionId/...` and `/linear/:connectionId/graphql` for the attempt's bound connection, token injected and refreshed in the gateway, scopes checked per `x-factory-operation`, Jira narrowed to the bound site | `server/src/gateway/routes/connection-route.ts`, `server/src/gateway/routes/jira.ts`, `server/src/gateway/routes/linear.ts`, `server/src/gateway/gateway-integrations.ts` | `server/test/gateway.connection-routes.test.ts`, `server/test-db/gateway-connections.test.ts` |

## Invariants

- The gateway reads ATLASSIAN_CLIENT_ID/SECRET and LINEAR_CLIENT_ID/SECRET like the board to refresh OAuth grants; Jira's API base defaults to api.atlassian.com without them, so an organization service-account connection is served with `Basic` auth on any board, and a Linear request without them answers 503.
- A connection route adds the bound connection's token inside the gateway and never returns it to a client.
- A read-only run is refused every operation, reads included: the operation name is the client's own header and the Linear route forwards any GraphQL body, so a read cannot be told from a write — `server/src/gateway/routes/connection-route.ts`, guarded by `server/test/gateway.connection-routes.test.ts`.
