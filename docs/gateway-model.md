# Gateway model routes

The gateway routes that carry a model call (Anthropic and the OpenAI-wire providers): which credential a request resolves, and which runners hold none. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |

## Invariants

- A model route resolves its credential from the secret store on every request and keeps none between requests.
