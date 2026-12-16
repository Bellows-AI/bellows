# Gateway GitHub routes

The gateway routes that carry GitHub traffic (git over HTTPS and the GitHub API) and the credential a runner, a step and a gate use for them. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |

## Invariants

- A GitHub route mints its upstream credential inside the gateway and never returns it to a client.
