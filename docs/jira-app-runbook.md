# Jira app runbook — registering the Atlassian OAuth app

The operator steps that turn on "Connect Jira": one Atlassian OAuth 2.0 (3LO) app per Bellows deployment. Until it
is registered and both variables are set, starting a connection answers 503 `INTEGRATION_NOT_CONFIGURED`
(`server/src/routes/integrations.ts`, `server/test/routes.integrations.test.ts`).

## 1. Register the app

1. Open the Atlassian developer console (`https://developer.atlassian.com/console/myapps/`) and choose Create, then
   OAuth 2.0 integration. Name it after the deployment.
2. Permissions, then Jira API, then Add, then Configure. Enable the classic scopes `read:jira-work` and
   `read:jira-user`, and `write:jira-work` (adding comments). `offline_access` is not listed there: the board asks
   for it in the authorize request, and it is what yields the refresh token.
3. Authorization, then OAuth 2.0 (3LO), then Add. Set the callback URL to
   `<callbackOrigin>/api/integrations/jira/callback`, where `<callbackOrigin>` is the origin the board derives from
   `PUBLIC_URL` (`integrations.callbackOrigin`, `server/src/config.ts`, `docs/configuration.md`) — for example
   `https://factory.example.com/api/integrations/jira/callback`. It must match exactly: a mismatch is refused by
   Atlassian at consent, before the board sees anything. One callback URL per console app; a second deployment on
   another origin needs its own app.
4. Settings: copy the Client ID and the Secret.

## 2. Distribution

| Deployment | Distribution |
| --- | --- |
| Self-hosted, every connecting account is the app owner's | Leave the app private; only its owner's account can consent. |
| Self-hosted or managed, other people's Atlassian accounts connect | Distribution, then Edit, set Distribution status to Sharing, fill the vendor and privacy-policy fields the console asks for, save. Without it a non-owner's consent screen is refused. |

A managed deployment is always the second row. Sharing is the console's switch; Bellows holds no per-account list.

## 3. Configure the board

| Where | Client id | Client secret |
| --- | --- | --- |
| Environment (`.env`, `docker-compose.yml`) | `ATLASSIAN_CLIENT_ID` | `ATLASSIAN_CLIENT_SECRET` |
| Helm chart | `integrations.jira.clientId` | `secret.atlassianClientSecret` (the Secret key `atlassian-client-secret`) |

Both or neither: one alone refuses to boot, naming the missing one. Restart the board after setting them. The
`ATLASSIAN_AUTHORIZE_URL`, `ATLASSIAN_TOKEN_URL` and `ATLASSIAN_API_URL` overrides exist for the e2e stub only
(`e2e/stub-idp.mjs`); never set them on a real deployment.

## 4. Check it

1. Sign in, Settings, Integrations, Browse integrations, the Jira card's Connect, optionally name one site, Continue to Atlassian.
2. Approve the consent. The page returns to Integrations with "Jira connected." and one card per site the account
   can reach (or the one named).
3. "Allow adding comments" on a connection's page asks Atlassian again with `write:jira-work` added; the row then shows `write`.

`e2e/jira-connections.spec.ts` walks these steps against the stand-in.

Refusals come back as one sentence on the page the consent started from; the codes are `AuthorizationFailure` in
`server/src/integrations/authorization-types.ts`.

## 5. When access ends

Atlassian sends a 3LO app no event when a person loses a site, revokes the app or leaves the Atlassian
organization, so the board looks (`docs/connections.md`, `server/src/integrations/account-recheck.ts`):

- **Periodic re-check.** Every replica runs a cycle each five minutes behind the `account-recheck` lease; one runs it
  at a time. It reads `GET /oauth/token/accessible-resources` for each Jira grant not confirmed in the last hour. A
  connection whose site is absent from a well-formed, non-empty list is revoked; a failed, timed-out, empty or
  malformed answer changes nothing and is retried.
- **Refresh refusal.** A refresh Atlassian refuses with `invalid_grant` revokes the grant's connections. A refresh that
  gets no answer leaves the grant to the existing `reconnect_required` handling.
- **Revoking** disconnects the connection, blanks its stored label, retires the grant's secret and writes a
  `connection.revoke` audit row naming the reason (`site-access-lost`, `grant-refused`, or `member-removed` when the
  person leaves the Bellows organization). The person connects again from Settings → Integrations.

A Jira connection stores the account id and the site host only, no email or display name (Atlassian's user privacy
guide asks apps not to store them). The Integrations page shows the site host as the account.

## Limits

- The token reaches every site the account can reach. Only the gateway holds it, and it sends a task's requests to
  the bound site alone (`docs/connections.md`, "Stated limits").
- One Atlassian account connects to one Bellows organization.
- Atlassian has no token revocation endpoint: Disconnect destroys Bellows' copy, and the account's authorization is
  removed in the Atlassian account settings.
