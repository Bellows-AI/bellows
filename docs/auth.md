# Authentication

Who a caller is, and which credential each route accepts.

| Concern | Code | Test |
| --- | --- | --- |
| Route credentials, chosen from the matched route pattern (`requirementOf`); question reports accept workers, answers require members; a credential lookup the database cannot answer is a 503 | `server/src/auth/plugin.ts` | `server/test/auth.enforcement.test.ts`, `server/test/auth.route-match.test.ts`, `server/test/auth.tokens.test.ts` |
| `AUTH_MODE`, its boot refusals, `AUTH_ALLOW_PUBLIC_BIND` | `server/src/config.ts` | `server/test/config.auth.test.ts` |
| Session cookie: signing, flags, expiry | `server/src/auth/session.ts` | `server/test/auth.session.test.ts` |
| OAuth round trip, state, redirect validation, `/me` (a present bearer is its credential — the CLI's `auth status`) | `server/src/routes/auth.ts`, `server/src/routes/auth-shared.ts`, `server/src/auth/github.ts` | `server/test/auth.oauth.sign-in.test.ts`, `server/test/auth.oauth.me.test.ts`, `server/test/auth.oauth.identity.test.ts`, `server/test/auth.tokens.test.ts` |
| The App install link for an account that already has installations (`GET /api/auth/github/install`, signs a reselect state) | `server/src/routes/auth.ts`, `web/src/components/InstallAppLink.tsx` | `server/test/routes.auth-install.test.ts`, `web/test/onboarding.render.test.tsx`, `e2e/auth.spec.ts` |
| Which installations a sign-in may use: the App's own list, one membership read per organization; the offline entry's stand-in | `server/src/auth/reachable-installations.ts`, `server/src/github/app-installations.ts` | `server/test/auth.oauth.selection.test.ts`, `server/test/github.app-token.test.ts` |
| Installation-selection screen, pending sign-in, repo scope | `server/src/routes/auth-onboarding.ts` | `server/test/auth.completion.test.ts` |
| Accounts, sessions, memberships, roles (SQL); onboarding setup state per membership (156; step `model` → `provider` in 177) and its `POST /api/onboarding/setup{,/complete}`; the provider step's save creates the executor, connection and default (org: admin-only) | `server/src/auth/store.ts`, `server/migrations/010_auth.sql`, `server/migrations/156_membership_setup.sql`, `server/migrations/177_onboarding_provider_step.sql`, `server/src/auth/setup-store.ts`, `server/src/routes/onboarding-setup.ts`, `server/src/routes/provider-setup.ts` | `server/test-db/auth-store.test.ts`, `server/test-db/migration.156-membership-setup.test.ts`, `server/test-db/migration.177-onboarding-provider-step.test.ts`, `server/test/routes.onboarding-setup.test.ts`, `server/test-db/provider-setup.routes.test.ts` |
| Personal (`fat_`), org (`oat_`) and agent (`agt_`) access tokens | `server/src/auth/access-token.ts`, `server/src/routes/tokens.ts`, `server/src/auth/agent-token-routes.ts`, `server/src/auth/agent-token-store.ts`, `server/src/routes/agent-tokens.ts` | `server/test/auth.tokens.test.ts`, `server/test-db/auth-store.access-tokens.test.ts`, `server/test/auth.agent-token.test.ts`, `server/test-db/agent-token.test.ts` |
| OAuth storage: clients (CIMD, DCR, the seeded built-in `bellows-cli`), codes, grant families, `mat_`/`mrt_` tokens, consent transaction, parked authorize requests | `server/src/auth/oauth-store.ts`, `server/src/auth/access-token.ts`, `server/migrations/122_oauth.sql`, `server/migrations/123_oauth_pending_authorize.sql`, `server/migrations/161_oauth_builtin_client.sql` | `server/test-db/auth-store.oauth-codes.test.ts`, `server/test-db/auth-store.oauth-tokens.test.ts`, `server/test-db/auth-store.oauth-consent.test.ts`, `server/test-db/auth-store.oauth-concurrency.test.ts`, `server/test-db/migration.161-oauth-builtin-client.test.ts` |
| MCP OAuth authorization server (only with `MCP_ENABLED` in github mode): metadata, authorize (+ `/resume`: the request is parked server-side, only an opaque id rides the return path), token, revoke, open DCR, consent and connected-apps APIs, the redirect-URI rule, the expiry sweep | `server/src/routes/oauth*.ts`, `server/src/oauth/redirect-match.ts`, `server/src/auth/oauth-sweep.ts` | `server/test/routes.oauth-metadata.test.ts`, `server/test/routes.oauth-register.test.ts`, `server/test/oauth.client-matrix.test.ts`, `server/test/oauth.redirect-match.test.ts`, `server/test-db/routes.oauth-*.test.ts`, `server/test-db/oauth.sdk-flow.test.ts` |
| MCP OAuth purge of expired codes, tokens and grant families | `server/src/auth/oauth-sweep.ts` | `server/test-db/auth-store.oauth-purge.test.ts` |
| Route classes (read / write per method + pattern), `Caller.scopes`, the bridged-caller binding, the `WWW-Authenticate` challenge | `server/src/route-class.ts`, `server/src/bridge-binding.ts`, `server/src/auth/oauth-challenge.ts`, `server/src/auth/plugin.ts` (`scopeAllows`) | `server/test/auth.enforcement.test.ts` ("has a row for every route"), `server/test/auth.route-class.test.ts` |
| Upload capability: `PUT /api/attachments/uploads/:capability` is an OPEN route (`OPEN_ROUTES`): its single-use, 15-minute `fcu_` segment IS the credential, bound to the minting credential and rechecked before the write. The URL is the secret: proxy path logs hold it until spent or expired | `server/src/auth/plugin.ts`, `server/src/attachments/upload-capability-store.ts`, `server/src/routes/attachment-uploads.ts`, `server/migrations/124_attachment_upload.sql` | `server/test/mcp.attachment-upload.test.ts`, `server/test-db/mcp.attachment-handoff.test.ts`, `server/test/auth.enforcement.test.ts` |
| Roster reads, role writes, an admin's remove and restore, invitations (the org's sign-in link beside GitHub's members not signed in yet) | `server/src/routes/org-members.ts`, `server/src/auth/member-removal.ts`, `server/src/auth/admin-promotion.ts` (sign-in admin bootstrap and GitHub-owner promotion) | `server/test/routes.org-members.test.ts`, `server/test/routes.org-member-access.test.ts`, `server/test/auth.membership-roster.test.ts` |
| Commerce plan push: `commerce` requirement, bearer `COMMERCE_TOKEN`, enforced in both `AUTH_MODE`s (`enforceCommerce`; [commerce.md](commerce.md)) | `server/src/auth/plugin.ts` | `server/test/auth.enforcement.test.ts`, `server/test/routes.commerce.test.ts` |
| Driver credentials (150): issue, list, revoke, rotate with an overlap window (operator API, `bellows operator *-credential`, or `driver-credential-cli.js` on the database); DRIVER_CREDENTIAL_SHA256 boot record; per-org claim key | `server/src/auth/driver-credentials.ts`, `server/src/auth/driver-credential-command.ts`, `server/src/auth/org-key.ts`, `cli/src/operator.ts` | `server/test-db/driver-credentials.test.ts`, `server/test-db/driver-credential-cli.test.ts`, `cli/test/operator.test.ts` |
| GitHub-side removal, signed webhook | `server/src/routes/webhook.ts` | `server/test/webhook.test.ts` |
| Membership re-check (App `Members: read`): at sign-in, on a session, `fat_` or `mat_` past `MEMBERSHIP_TTL_MS` (10 min), in a 5-minute pass; owner to admin; an admin's removal block and its restore | `server/src/auth/membership.ts`, `server/src/auth/membership-guard.ts`, `server/src/auth/membership-store.ts`, `server/migrations/137_membership_recheck.sql` | `server/test/auth.membership-reader.test.ts`, `server/test-db/auth-membership.test.ts` |
| CLI sign-in (`bellows auth login` / `logout`): loopback + PKCE as `bellows-cli`, the settings file's `oauth` entry (`FACTORY_TOKEN`, then `token`, win; sent only to its own board), lockfile refresh, revoke on logout | `cli/src/login.ts`, `cli/src/credentials.ts`, `cli/src/config.ts` | `cli/test/login.test.ts`, `cli/test/credentials.test.ts`, `server/test-db/cli.oauth-login.test.ts` |
| Sign-in in a real browser | `e2e/auth.spec.ts`, `e2e/stub-idp.mjs`, `e2e/signin.ts` | the `auth` Playwright project (`playwright.config.ts`) |

See also [organizations.md](organizations.md), [configuration.md](configuration.md), [security.md](security.md), [api.md](api.md).

## Invariants

- **Active GitHub organization membership IS membership**, a user installation its owner's alone; the App's credentials decide it, the sign-in token has no scope. `signIn` upserts one `organization` and `org_membership` per SELECTED
  installation and deletes memberships outside it. An unconfirmed installation is kept if held, never offered otherwise; a failed list fails the sign-in. `server/src/auth/store.ts`,
  `server/src/auth/reachable-installations.ts`, `server/test-db/auth-store.test.ts`.
- **Every credential's reach is a live `org_membership` join** (`findSession`, `findPersonalToken`,
  `findOrgToken`), so a removed membership ends sessions and both token kinds on the next request. Setup state rides that row, so no separate read can push an existing member into onboarding; memberships older than 156 read completed, and `AUTH_MODE=none` always does.
  `server/test-db/auth-store.access-tokens.test.ts`, `server/test-db/auth-membership.test.ts`, `server/test/auth.oauth.me.test.ts`.
- **Admin is the GitHub owner where the installation grants `Members: read`**: an active `admin` org role, or a
  user installation's own account, lands `admin` at sign-in and at the re-check; nothing GitHub says demotes. Where
  GitHub gave no membership answer (permission not accepted yet, or unconfirmed) an org's first membership lands
  `admin`. Demoting the last admin is `409 LAST_ADMIN`. `server/test/routes.org-members.test.ts`,
  `server/test-db/auth-membership.test.ts`.
- **Only a confirmed non-membership revokes.** A 200 counts only with the asked `user.id` and `organization.id`, a 404
  once org login and user id are confirmed (a renamed login re-asked once); on a user installation, anybody but its own account; anything else is `unknown`, stamps
  `checked_at`, revokes nothing. A stale check alone never refuses. `server/test/auth.membership-reader.test.ts`.
- **Every membership deletion is `endMemberships`** (sign-in sweep, webhook, re-check, admin removal): membership, sessions in that org, personal tokens and OAuth grant families there, in one transaction, so a later membership revives no old credential. Onboarding writes an allowlist only for an org the sign-in admitted. `server/test-db/auth-membership.test.ts`.
- **An admin's removal is a block row** (`org_membership_removal`): sign-in admits no blocked `(org, user)` until a
  restore deletes the row; the last admin is refused. An invitation is only the sign-in link, so GitHub still decides
  who gets in; it pre-ticks its org if reported and unblocked. `server/test-db/auth-membership.test.ts`, `e2e/members.spec.ts`.
- **The role a route needs is its `ROUTE_CLASSES` row's 4th column**, checked once in the auth hook for every user
  caller (cookie, `fat_`, API `mat_`, bridged): an `admin` row is `403` to a member before the handler runs. `admin` is the
  org-wide administration (org tokens, org and repository env, the roster, org executors, skills and notification
  subscriptions); a row-dependent rule (author or admin, an org-scope body) stays in its handler.
  `server/src/route-class.ts`, `server/test/auth.route-class.test.ts`, `server/test/auth.route-role.test.ts`.
- **Only the sha-256 is stored** (sessions, both token kinds, the pending sign-in row), and the cookie is
  `SameSite=Lax`: the callback is a cross-site top-level GET. `server/src/auth/session.ts`,
  `server/test/auth.session.test.ts`.
- **The credential class is the matched route's, never a re-parse of the URL.** Every worker and connector pattern names its row `:id`. `server/src/auth/plugin.ts`, `server/test/auth.route-match.test.ts`.
- **Four credential kinds, one per request, no fall-through.** A bearer on a session route wins over the cookie; a worker token is refused on human routes and vice versa; an `oat_` reaches only `ORG_TOKEN_ROUTES` and is `403` off it. A `mat_` reaches by its audience: an API one holding `factory:full` acts as its member's `fat_` wherever a `fat_` reaches (class `none`, branch and OTLP included, never scope-checked) and is `401` on `/api/mcp`; an MCP one is `401` everywhere else; neither falls back to a cookie. `server/src/auth/plugin.ts` (`resolveBearer`), `server/test/auth.enforcement.test.ts`, `server/test-db/routes.oauth-api-audience.test.ts`.
- **An `agt_` reaches nothing it was not registered for.** `allowAgentTokenRoute` (called by the route's own plugin) names each reachable route; the path `:id` must be the token's agent uuid, never a slug; everything else is `403 AGENT_TOKEN_FORBIDDEN`. Disabling or deleting the agent revokes its tokens (a trigger in migration 182); an issuer leaving does not. `server/src/auth/agent-token-routes.ts`, `server/src/auth/agent-token-auth.ts` (`resolveAgentToken`), `server/test/auth.agent-token.test.ts`.
- **A bridged caller exists only as a symbol on an injected request class.** It beats the cookie and the bearer, is
  checked against its route class (`403 insufficient_scope` plus a `WWW-Authenticate` challenge; an unclassified route
  is refused; credential, secret, connection and membership routes are class `none`, refused whatever the scopes; a
  bound caller on a non-human route is refused), and no header, query or body can create one. A new human route needs a `ROUTE_CLASSES` row. The one exception to "human routes only" is `BRIDGE_OPEN_ROUTES` (`bridgeOpen`: `GET /api/auth/me`, `GET /api/version`), which the `whoami` tool reads; every other open route is refused.
  `server/src/bridge-binding.ts`, `server/test/auth.enforcement.test.ts`, `server/test/auth.route-class.test.ts`, `server/test/auth.me-bridged.test.ts`.
- **The OAuth server is S256-only and public-client-only.** `plain` or a missing challenge is refused at authorize
  (the store has no method column); the token endpoint takes a form or JSON body, and the form parser exists in that
  one plugin scope so no other route accepts a form post. A redirect URI matches a registered one exactly, except an
  RFC 8252 section 7.3 loopback URI (`http` on `127.0.0.1`, `[::1]` or `localhost`) where only the port may differ;
  that portless registration is a deliberate non-conformance with exact matching. An unknown client or redirect is
  shown, never redirected. `server/src/oauth/redirect-match.ts`, `server/test/oauth.redirect-match.test.ts`.
- **Clients register two ways, both public (`none`) and both through one validator.** A URL `client_id` is a Client
  ID Metadata Document, fetched at authorize (never at `/token`, which reads the stored row) and cached in
  `oauth_client` for an hour; a fetch that fails or returns a bad document keeps a cached client for at most 24 hours
  past its fetch. A fetch that could not be confirmed (timeout, network, busy, rate limited, or any failure past that
  cap) is a 503, never an unknown client; only a definite refusal of an uncached id is. `POST /api/oauth/register`
  (RFC 7591) mints a server-side `dcr_` id; unused `dcr` and `cimd` clients with no live grant expire after 30 days. Registration is unauthenticated, so it is never bridgeable and is rate limited per caller address and per
  replica **in this process only**, behind a proxy the address is the proxy's. A secret or another auth method is
  refused; a grant this server does not issue is dropped, `authorization_code` is required. `server/src/oauth/client-metadata.ts`, `server/src/oauth/client-resolver.ts`,
  `server/src/routes/oauth-register.ts`, `server/test/oauth.client-resolver.test.ts`, `server/test-db/oauth.client-registration.test.ts`.
- **The built-in CLI client is seeded, never registered** (`bellows-cli`, kind `builtin`, never purged): it alone gets the API audience (`${issuer}/api`) and `factory:full`, every other client `/api/mcp` and `SCOPES`; a missing resource or scope takes the client's own, the other's is `invalid_target` / `invalid_scope`. `server/src/routes/oauth-http.ts` (`resourceFor`, `scopesFor`), `server/test-db/routes.oauth-api-audience.test.ts`.
- **Consent is the cookie session and nothing else.** Approve and deny need the signed-in session, the transaction id
  and its CSRF value (carried once, in the fragment of the redirect to `/oauth/consent`), a JSON body, and read nothing
  else but an optional `orgId` (default the session's, refused unless the caller belongs to it; the grant binds to it):
  scopes, redirect, resource and client were frozen at authorize, the user comes from the live session.
  A `mat_` or `fat_` never approves its own grant. `server/test-db/routes.oauth-consent.test.ts`.
- **The connected-apps routes are the cookie session and route-class `none`.** A member lists and ends only their own
  live grant families across every organization they belong to (each row names its org; `lastIssuedAt` is the newest
  token minted, not the last use); another member's, unknown and ended ids are one 404, and a `mat_` can neither list nor end a grant. `server/src/routes/oauth-grants.ts`,
  `server/test-db/routes.oauth-grants.test.ts`.
- **No page frames the app:** the CSP carries `frame-ancestors 'none'` and every response `X-Frame-Options: DENY`, so
  the consent screen cannot be clickjacked. `server/src/app-base.ts`, `server/test/app.base.test.ts`.
- **A refresh narrows against the presented token's scopes**, not the family's: once narrowed, a grant cannot widen
  back. A store call that throws on the token, revoke or authorize path is `503`, never `invalid_grant`.
  `server/test-db/routes.oauth-token.test.ts`.
- **An MCP token is never logged.** Redaction is by value, so the guarantee is that no log line carries the
  `Authorization` header. `server/test/auth.enforcement.test.ts`.
- **`AUTH_MODE=none` synthesises a caller rather than skipping the hook**; it refuses a non-loopback `HOST`
  unless `AUTH_ALLOW_PUBLIC_BIND=1`, and `docker-compose.yml` pins `github`. `server/src/config.ts`,
  `server/src/db/migrate.ts` (`LOCAL_LOGIN`), `server/test/config.auth.test.ts`.
- **An idempotency key is scoped to org, caller, operation and, for a task caller, its thread** (`server/src/db/jobs/job-store-idempotency.ts:keyOfCaller`); a replay re-passes the credential check.
  `server/src/db/jobs/job-store-idempotency.ts`, `server/test-db/job-store.idempotency.test.ts`.
- **An org admin may follow up, retry and control the wait of another member's task**; the row's `created_by` is the
  admin, the run executes as the thread root's `execution_user_id`. `server/src/db/jobs/job-store-thread-actions.ts`,
  `server/test-db/job-store.admin-actions.test.ts`.
- **The restore reads (`checkpoint`, `transcripts`) and an attachment's content are worker routes whose credential is the job's live lease** in the body: a lost, foreign or unknown lease reads nothing, and the file must be in that job's effective set, read fresh each call (a review's lease reads only its own row's set). `server/src/routes/jobs/job-handlers-restore.ts`, `server/src/routes/jobs/job-handlers-attachment-content.ts`, `server/test/auth.enforcement.test.ts`, `server/test/routes.restore.test.ts`, `server/test/routes.attachment-content.test.ts`.
- **A worker credential is a per-driver `drv_` (hash stored, shown once) for named orgs or the pool; there is no shared board secret**: a scoped one claims only its orgs' queues, is `403` (never the `404` a driver reads as removed) on another org's row, and on a lease lookup naming one; revoked or past its rotation overlap it is `401` from its next call, a lookup failure `503`. The driver reads 401/403 as no verdict (it retries, re-reading `DRIVER_CREDENTIAL_FILE`, and leaves the run to its lease), so its runs are adopted by another driver. `server/src/auth/worker-auth.ts`, `driver/src/board/board-retry.ts`, `server/test-db/driver-credentials.test.ts`, `driver/test/takeover-sim.test.ts`.
- **The branch and OTLP routes demand an org-bound credential in github mode**: the branch route the runner's lease
  pair, the OTLP routes its job id + ingest token ([telemetry.md](telemetry.md)), either one or a `fat_` token; no
  deployment-wide ingest secret. `server/src/auth/plugin.ts`, `server/test/auth.enforcement.test.ts`.

## Stated limits

- Membership is not a sandbox: every member sees every repo the installation reports and may queue a command an
  agent runs ([security.md](security.md)).
- Org `member_removed` events fire for organization installations only; a user-account removal is caught one
  sign-in late by the selection sweep.
- An API `mat_` (1 h) or its `mrt_` (30 days) is full access: it can mint a permanent `fat_`, and any local program can present the built-in client id, so consent says "full access" and is the only control (`web/src/oauth-client.ts`).
- A lost refresh response leaves a spent `mrt_` with the client; its next refresh trips reuse detection, ends the grant and forces a new sign-in. `server/test-db/routes.oauth-api-audience.test.ts`.
