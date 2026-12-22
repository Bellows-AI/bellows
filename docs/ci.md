# CI

Five workflows and no configured secret — the only credentials are `github.token` and the `npm` job's OIDC
token, and `core/test/ci-workflows.test.ts` pins every claim below.

| Concern | Code | Test |
| --- | --- | --- |
| Validation, the db suite (`test-db`), the offline chart lane (`chart`: checksum-pinned helm, `helm lint` and `scripts/test-k8s.sh` template assertions on every pull request) and the browser lane | `.github/workflows/ci.yml`, `vitest.db.config.ts` | `core/test/ci-workflows.test.ts` |
| Tag fold, buildkit mirror, image matrix, scan gate, manifest, chart publish | `.github/workflows/release-image.yml`, `.trivyignore` | `core/test/ci-workflows.test.ts` |
| CLI publish: `@bellows-ai/bellows-cli` on npmjs.org, trusted publishing, `VERSION` stamped over `0.0.0` | `.github/workflows/release-image.yml` (`npm`), `cli/package.json`, `cli/src/version.ts` | `core/test/ci-workflows.test.ts`, `cli/test/diagnostics.test.ts` |
| Release command: refuses unless main's CI run for HEAD is green; patch bump (`--minor`: `X.(Y+1).0`), version-only commit, tag, atomic push; `--rc` tags HEAD `vX.Y.Z-rc`, `-rc-2`, … and pushes only the tag | `scripts/release.sh`, `VERSION` | `core/test/release-script.test.ts` |
| Release images; separate core/server/web compilation stages and source-only build inputs | `docker/Dockerfile`, `docker/driver.Dockerfile`, `docker/{claude,opencode}-executor/`, `docker/executor-common/` | `driver/test/executor-images.test.ts`, `driver/test/compose.test.ts` |
| Dev runner image: what `.bellows.yaml` gates run in (docker CLI, compose, buildx, helm, jq, psql, chromium libraries), each download pinned by version and per-arch sha256, released with the others | `docker/dev-runner/Dockerfile`, `.github/workflows/release-image.yml` | `driver/test/dev-runner-image.test.ts`, `core/test/release-dev-runner.test.ts` |
| Merge queue: `merge_group` runs `validate` and `test-db` (never `e2e`); red-main alert: `notify-red-main` (a red push to main or nightly run) opens or comments on one `CI is red on main` issue | `.github/workflows/ci.yml` | `core/test/ci-workflows.test.ts` |
| Browser-lane databases and ports | `e2e/reset-db.mjs`, `playwright.config.ts` | `core/test/e2e-config.test.ts` |
| Postgres mirror: the compose pin copied from `mirror.gcr.io` to `ghcr.io/bellows-ai/postgres:17`, weekly and on demand | `.github/workflows/mirror-images.yml` | `core/test/ci-workflows.test.ts` |
| Dockerd mirror: the chart's `runner.docker.image` copied by its pinned digest from `mirror.gcr.io` to `ghcr.io/bellows-ai/docker:<tag>` and checked against the pin, weekly and on demand, so a `global.imageRegistry` install pulls it | `.github/workflows/mirror-images.yml` (`dind`), `charts/factory/values.yaml` | `core/test/ci-workflows.test.ts` |
| Digest pins: external `FROM`s and the chart's collector and dockerd images by index digest, re-resolved weekly into a pull request | `scripts/pin-digests.sh`, `.github/workflows/mirror-images.yml` (`pin-digests`), `charts/factory/templates/_helpers.tpl` | `driver/test/executor-images.test.ts`, `core/test/ci-workflows.test.ts`, `scripts/test-k8s.sh` |
| Nightly/on-demand browser lane: `@nightly` specs and the specimen, never on the merge path | `.github/workflows/ui-nightly.yml`, `playwright.nightly.config.ts` | `core/test/ci-workflows.test.ts`, `core/test/e2e-config.test.ts` |
| Nightly/on-demand kind lane (`test-k8s.sh --cluster --phase`: the light phases share a cell, one cell for each other phase but `bench`) and docker lane (`test:jobs` minus two phases), evidence bundles uploaded, red run opens or comments on one `Nightly lanes are red` issue via `github.token` | `.github/workflows/lanes-nightly.yml`, `scripts/test-k8s.sh`, `scripts/test-jobs.sh` | `core/test/ci-workflows.test.ts` |

## Invariants

- **`npm run build` precedes `npm test`**, so a broken `core/dist` reports as a build failure; `npm run typecheck` follows, covering every `*/tsconfig.test.json` and `e2e/`. `core/test/typecheck-coverage.test.ts`.
- **A pull request runs the selection; every other trigger runs the full suites.** `validate` runs `npm run test:changed`
  and `test-db` runs `npm run test:changed -- --db`, with `TEST_CHANGED_BASE=origin/<base_ref>` and `fetch-depth: 0`: a
  shallow clone makes `git merge-base` fail the job, never select nothing. A path the selector cannot map runs
  everything, `--db` included. A push to `main`, `merge_group`, `workflow_call` (release) and the nightly `schedule`
  run `npm test` and `npm run test:db`; a red push or nightly run alerts. A `schedule` runs only from the default
  branch. `core/test/ci-workflows.test.ts`, `core/test/test-changed.test.ts`.
- **`validate` and `test-db` run on every pull request to `main` or a `project-*` branch**; the `test-db` job runs the DB suites, beside `validate`, against a `postgres:17` service whose database ends `_test` — the only coverage the SQL and the migrations have. It also runs a `moto` AWS emulator and a dev-mode `vault` (GHCR mirrors of the compose pins, `mirror-images.yml`) with `SECRETS_TEST_REQUIRE_AWS=1` and `SECRETS_TEST_REQUIRE_VAULT=1`, so an unreachable provider fails the job instead of skipping the external-store suites. `.github/workflows/ci.yml`, `core/test/ci-workflows.test.ts`.
- **The `e2e` job runs only on a push to `main`**, with a `postgres:17` service, `factory_e2e` and `factory_auth_e2e` created by hand (`e2e/reset-db.mjs` truncates but never creates), and chromium.
- **The merge queue is a repository setting**: until it is on, `merge_group` is inert. `notify-red-main` holds `issues: write` only.
- **A push to `main` that changes only `VERSION` skips CI; its tag still validates** through the `workflow_call` `release-image.yml` makes. No release commit carries `[skip ci]`.
- **Node is `24`, matching `docker/Dockerfile`'s runtime base**; no `.nvmrc`, the test is the only pin.
- **Every base image pulls from `mirror.gcr.io/library/`**. Buildkit comes from `mirror.gcr.io/moby/buildkit`, pulled once per release by the `buildkit` job into `<registry>/buildkit`; every build cell boots from that mirror.
- **No job service pulls from ECR Public** (a service is pulled before any step, so it can neither log in nor retry). Every `postgres` service pulls the GHCR mirror with `github.actor`/`github.token` under `packages: read`; only the two mirror pulls retry, and only on `toomanyrequests`.
- **Every `uses:` on a job holding `packages: write` is GitHub-owned**, pinned by major tag; Trivy runs as a pinned container and helm from a checksum-verified tarball.
- **Each build job builds to a tarball, scans it, and only then runs `docker login`**; the one earlier login, for the buildkit pull, is logged out before the scan. Two Trivy passes: SARIF upload (`--exit-code 0`) and the gate (`--exit-code 1`, `CRITICAL,HIGH`), narrowed only by `--ignore-unfixed` and `--skip-files /usr/local/bin/acli`.
- **All four images the chart renders, and the dev runner image, are built, each architecture natively**, pushed as `<image>:<tag>-<arch>` and merged by `manifest`; `--provenance=false` keeps the merge from nesting manifest lists. The collector image is mirrored too, its tag and digest read from `charts/factory/values.yaml` and copied by digest, then checked against it.
- **The chart publishes after `manifest`, never beside it.** `--version` is the tag minus its `v`; `--app-version` is the tag exactly, which `factory.image` falls back to. Each package's first push is private ([eks-runbook.md](eks-runbook.md), step 3).
- **`npm` is the only job holding `id-token: write`**, and needs only `validate`. npmjs.com's trusted publisher for `@bellows-ai/bellows-cli` must name `Bellows-AI/bellows` and `release-image.yml`, or the publish is refused; a tag that disagrees with `VERSION` publishes nothing. A `-rc` tag skips the job: candidates ship images and the chart only.

## Stated limits

- **The four chart images this release builds stay tag-addressed** by the chart's appVersion: their digest does not exist until `manifest` pushes them, so `values.yaml` leaves their `digest:` empty. Everything external is digest-pinned.
- **The weekly re-pin pull request is opened with `github.token`, so CI does not run on it** until a maintainer re-pushes it, and the repository must allow Actions to create pull requests.
- A re-pinned dockerd digest reaches the GHCR mirror on the next `mirror-images.yml` run after its pull request merges, not at release.
- CI cannot pull `ghcr.io/bellows-ai/postgres:17` until `mirror-images.yml` has run once; a fork pull request reads it only while the package grants this repository access.
- `driver/test/executor-images.test.ts` and `driver/test/review-reply-script.test.ts` spawn real processes and can time out on a contended runner; re-run the job.
- No lane runs a real cloud cluster ([eks-runbook.md](eks-runbook.md)); pull-request CI runs only the offline chart phase of `npm run test:k8s`, and the kind and docker lanes run nightly. The nightly docker lane leaves out the compose-driver and question-round-trip phases of `scripts/test-jobs.sh`: on ubuntu-latest 9 checks need host networking to reach the loopback-only open board ([executor-testing.md](executor-testing.md)).
- **A migration runs the whole DB suite; it is not mapped to the suites of the tables it touches.** Measured at 03aef6eb
  over the last 200 commits: 114 of the 181 migrations changed carry a view, policy, trigger, function, foreign key or
  grant, and every suite's template database runs all of them (`server/test-db/harness.ts`). `DB_FULL` in
  `scripts/test-changed.mjs` stays.
