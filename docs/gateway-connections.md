# Gateway connection routes

The gateway routes that carry Jira and Linear traffic for the attempt's bound connections. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |

## Invariants

- A connection route adds the bound connection's token inside the gateway and never returns it to a client.
