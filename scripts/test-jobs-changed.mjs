#!/usr/bin/env node
// Which test:jobs phases a change set needs — the ONE path-to-phase map behind
// `scripts/test-jobs.sh --changed <base>`. Pinned by server/test/test-jobs.changed.test.ts: every
// phase is reachable, and every tracked file under driver/src, docker/, scripts/, server/src,
// server/migrations and core/src matches a rule here (an unmatched path is a test failure, not a silent full lane).
//
//   node scripts/test-jobs-changed.mjs <base>         paths from `git diff --name-only $(git merge-base <base> HEAD)`
//                                                     plus untracked files
//   node scripts/test-jobs-changed.mjs --files        paths on stdin, one per line
//   add --json for the whole verdict on stdout
//
// stdout: a comma list of phases, `full`, or nothing. stderr: one line per decision.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// In the order scripts/test-jobs.sh runs them.
export const PHASES = [
    'board',
    'driver',
    'services',
    'orphan-reaper',
    'node-disruption',
    'driver-kill',
    'run-deadline',
    'capacity',
    'review',
    'acceptance',
    'compose-driver',
    'auth',
    'cooperative-stop',
    'tool-isolation',
    'credential-canary',
    'image-checks',
    'repo-skills',
    'ask-user-question',
    'question-round-trip',
    'finish-gate',
    'pinned-skills',
    'replay',
    'subtasks',
    'mcp',
    'agent-action',
    'claude-gateway',
];

export const FULL = 'full';
// No lane executes the path: a unit test, the kubernetes lane, a doc.
export const NONE = 'none';

// The phases that boot a real agent CLI image (make runners) against the scripted model endpoint.
const REAL = ['cooperative-stop', 'tool-isolation', 'credential-canary', 'ask-user-question', 'question-round-trip', 'finish-gate', 'repo-skills', 'pinned-skills'];
const RECOVERY = ['node-disruption', 'driver-kill'];

// [pattern, phases | FULL | NONE, reason]. First match wins, so a specific file precedes its directory.
export const RULES = [
    // --- the shared fixture: every board phase builds on it -------------------------------------
    [/^scripts\/(test-jobs\.sh|test-jobs-changed\.mjs|stub-agent\.sh|stub-runner\.Dockerfile|lane-git-origin\.mjs|lane-gh\.sh|lane-lib\.sh|lane-api\.mjs|lane-connection\.mjs|lane-slow-jobs\.mjs)$/, FULL, 'lane harness and stub image'],
    // One file per phase (scripts/lanes/jobs): a phase file runs that phase; the fixture the services phases share runs them all.
    [/^scripts\/lanes\/jobs\/service-fixture\.sh$/, ['services', 'orphan-reaper', 'node-disruption'], 'the service fixture three phases build on'],
    ...PHASES.map((phase) => [new RegExp(`^scripts/lanes/jobs/${phase}\\.sh$`), [phase], 'its own phase file']),
    [/^scripts\/lanes\/k8s\/[a-z-]+\.sh$/, NONE, 'kubernetes lane phases, covered by test:k8s'],
    [/^scripts\/lane-model-call\.cjs$/, NONE, 'the kind lane stub client of the gateway call, covered by test:k8s'],
    [/^scripts\/lane-subtask-probe\.cjs$/, ['subtasks'], 'what a subtask tries; the kind subtasks phase runs it too'],
    [/^scripts\/lane-read-only-probe\.cjs$/, ['driver'], 'what a read-only agent tries; the kind workspace phase runs it too'],
    [/^scripts\/lane-opencode-call\.cjs$/, NONE, 'the kind lane stub client of the OpenCode gateway case, covered by test:k8s'],
    [/^scripts\/secrets-init\.mjs$/, NONE, 'writes secrets.env for a development checkout; pinned by server/test/secrets.environment.test.ts'],
    [/^scripts\/org-erasure\.mjs$/, NONE, 'an operator script over the board API; pinned by server/test-db/org-erasure-script.test.ts'],
    [/^scripts\/gate-pg-fast\.sh$/, NONE, "this repository's test:db gate postgres tuning; pinned by server/test/bellows.test.ts"],
    [/^scripts\/gate-diag(-pod)?\.sh$/, NONE, 'the gate diagnostic pass; pinned by server/test/gate-diag.test.ts'],
    [/^scripts\/gate-test-changed\.sh$/, NONE, "this repository's test and test:db gate wrapper; pinned by server/test/gate-test-changed.test.ts"],
    [/^scripts\/gate-report(er)?\.mjs$/, NONE, "the gates' report mailbox and vitest reporter; pinned by server/test/gate-reporter.test.ts"],
    [/^scripts\/gate-ui\.sh$/, NONE, "this repository's ui gate wrapper; pinned by server/test/gate-ui.test.ts"],
    [/^scripts\/gate-base\.sh$/, NONE, "this repository's gate base resolution; pinned by server/test/gate-test-changed.test.ts"],
    [/^scripts\/test-jobs-groups\.mjs$/, NONE, '--parallel scheduling only; pinned by server/test/test-jobs.groups.test.ts'],
    [/^driver\/src\/scripts\/(supervisor\.cjs|node-eval-bootstrap\.cjs|task-init\.sh|task-checkout\.cjs|git-probe\.cjs|git-harden\.cjs)$/, FULL, 'runs inside every task'],
    [/^docker\/executor-common\/(ctl-agent\.cjs|factory-launch\.sh|factory-tool\.cjs|tool-bash\.sh)$/, FULL, 'copied into the stub runner image'],
    [/^docker\/init-databases\.sh$/, FULL, 'postgres bootstrap'],
    [/^driver\/src\/(claim|config|index|strip-secret-store-env|runner|runner-plan\/runner-plan|executors|docker\/docker|docker\/docker-runner|docker\/docker-fence|docker\/docker-thread-fence|thread-fence|docker\/docker-runner-support|docker\/docker-create-runner|loop\/loop|loop\/loop-run|loop\/loop-types|loop\/loop-helpers|supervisor\/helpers|http|container-scripts|exec-codes|labels|json-parse|timestamps|runner-classes|quantities|git-identity)\.ts$/, FULL, 'driver core every phase runs through'],
    [/^server\/src\/(route-class|bridge-binding)\.ts$/, FULL, 'authentication every request passes: the route class and the bridged-caller binding'],
    [/^server\/src\/auth\/(caller-methods|task-caller|task-principal)\.ts$/, ['mcp'], 'the MCP endpoint\'s task principal'],
    [/^server\/src\/db\/board-access\.ts$/, ['mcp', 'claude-gateway'], 'which run may call the board, asked by the gateway and the MCP endpoint'],
    [/^server\/src\/mcp\//, ['subtasks', 'mcp'], 'MCP server: the subtasks phase calls its task tools'],
    [/^server\/src\/(auth\/oauth|routes\/oauth)/, ['mcp'], 'the MCP OAuth authorization server'],
    [/^scripts\/mcp-phase-client\.mjs$/, ['mcp'], 'the mcp phase client'],
    [/^scripts\/agent-action\.ref$/, ['agent-action'], 'the pinned Action the agent-action phase runs'],
    // The auth plugin, its worker, session and route-class checks and the auth store judge every request, the claim's included.
    [/^server\/src\/routes\/agent-invoke\.ts$/, FULL, 'registers the agent-token routes at boot'],
    [/^server\/src\/agents\/comment-trigger\.ts$/, FULL, 'starts the agent-trigger-retry loop at boot'],
    [/^server\/src\/auth\/(plugin|request-limits|session|store|worker-auth|driver-credentials|access-token|agent-token-routes|agent-token-auth|agent-token-store|token-view|membership-guard|membership-store|membership|invite-store|admin-promotion|member-removal|org-key|setup-store)\.ts$/, FULL, 'authentication every request passes'],
    [/^server\/src\/auth\/(github|offline-installations|reachable-installations)\.ts$/, ['auth', 'capacity', 'mcp', 'pinned-skills'], 'GitHub sign-in, built only by the AUTH_MODE=github boards'],
    [/^server\/src\/auth\/driver-credential-(cli|command)\.ts$/, NONE, 'the driver credential command line, not called by any jobs phase'],

    // --- the board (server/src, core/src, server/migrations) ----------------------------------------
    // Derived from what the lane calls: the routes in scripts/test-jobs.sh, scripts/lanes/jobs/*.sh and the helpers they
    // run, the driver's board client, the runner images' board calls, and the MCP tools scripts/mcp-phase-client.mjs
    // calls; then route -> handler -> store, and the loops server/src/main.ts starts on every board. Adding a lane call
    // to an area marked NONE or to one phase moves its rule here in the same change. Unproven stays full.
    [/^server\/migrations\//, FULL, 'the schema every board migrates at boot'],
    [/^core\/src\//, FULL, 'shared with the board through the core index re-export; a path cannot show which board module uses it'],
    [/^server\/src\/(main|app|app-base|web-root|config-posthog|posthog-funnel|index|offline|orgs|shutdown|cache|interval-loop|abortable-sleep|identifiers|guards|error-handler|repo-label|metrics|log|otel|otel-register|otel-scrub|otel-idle|board-span|pg-trace|timing|version|tar|config(-[a-z-]+)?)\.ts$/, FULL, 'board boot, configuration and wiring'],
    [/^server\/src\/areas\//, FULL, 'the app composition: each area registers its routes for buildApp'],
    [/^server\/src\/connection-ids\.ts$/, FULL, 'the connection ids a task create and its preflight parse, on every phase'],
    // The replay surface runs only in the replay phase: its routes and store, the diff script and the CLI commands the phase drives.
    [/^server\/src\/(routes\/jobs\/replays|db\/jobs\/job-store-replays)\.ts$/, ['replay'], 'the replay routes and store, run by the replay phase'],
    [/^driver\/src\/scripts\/replay-diff\.cjs$/, ['replay'], 'the replay diff script, run inside a replay'],
    [/^cli\/src\/([a-z-]+\/)?[a-z-]*replay[a-z-]*\.ts$/, ['replay'], 'the replay commands the replay phase drives'],
    [/^server\/src\/routes\/tasks\.ts$/, ['replay'], 'the task list the replay phase reads to prove a replay is absent'],
    [/^server\/src\/(routes\/jobs|db\/jobs|db\/workflows)\//, FULL, 'the job, claim and workflow path every phase runs'],
    [/^server\/src\/(workspace|github|artifacts|telemetry|notifications|agent-replies|orchestration)\//, FULL, 'plan reads, GitHub reads, artifacts, runner telemetry and the notification outbox and the agent reply delivery loop and the orchestration wake loop every board runs'],
    [/^server\/src\/secrets\/rotate-(cli|args)\.ts$/, NONE, 'the rotation command line, not called by any jobs phase'],
    [/^server\/src\/secrets\//, FULL, 'the secret store every board opens'],
    [/^server\/src\/(pr-follower|pr-reader|stats-service|skills|skill-catalog|subagents)\.ts$/, FULL, 'the PR follower and stats warm-up every board runs, and the skill catalog every create reads'],
    [/^server\/src\/db\/(pool|migrate|org-sql|org-tables|org-status|audit-log|lease-types|attempt-of-lease|attempt-of-gateway-token|gateway-token|restore-types|object-write-fence|operation-receipts|env-var-store|org-subagent-store|env-secrets|user-executor-store|executor-default-store|executor-provider-migration|executor-provider-plan|executor-provider-resolve|executor-personal-replace|executor-connection-selection|executor-setup-rows|provider-setup-store|provider-connection-move|provider-connection-cant-run|executor-credentials|executor-own-config|stored-repos|tracked-repos|master-prompt|review-prompt|evidence-policy|follow-up-recap|gate-report|task-summary|plan-limits|plan-allowances|outbox-backoff|pr-follow-store|pr-lifecycle-store|org-retention|org-purge|skill-store|connection-bindings|connection-bindable|org-connections|env-var-write|artifact-read|artifact-store|attachment-unavailable|binding-standing|telemetry-errors|usage-facts|usage-reconciliation)\.ts$/, FULL, 'stores the job path, the claim or a boot loop uses'],
    // The claim reads a profile's selected connection through this store (job-store-claim-executor.ts), so every phase's claim runs it.
    [/^server\/src\/db\/provider-connection(-(secrets|store))?\.ts$/, FULL, 'the provider connection store the claim reads for a profile that selects one'],
    // What server/src/main.ts starts on every board (pinned by the test from its start* imports): a loop's first pass runs
    // at boot. Integration recovery reads every integration module and the grants; commerce delivery is called and returns
    // at its COMMERCE_ENABLED check.
    [/^server\/src\/(integrations\/|db\/(connection-grants|connection-revocation|background-lease)\.ts$|skills\/skill-collector\.ts$|commerce\/commerce-loop\.ts$)/, FULL, 'a loop every board starts at boot, and what it reads'],
    [/^server\/src\/(provider-keys\/|net\/pinned-request\.ts$)/, FULL, 'the provider key check server/src/main.ts builds on every board'],
    [/^server\/src\/oauth\/(rate-limit|special-use-address)\.ts$/, FULL, 'the rate limiter every request passes'],
    [/^server\/src\/db\/artifact-(version|grant)-store\.ts$/, ['driver', 'pinned-skills'], 'published artifact versions: the claim lists them and the driver fetches them as input files, the way task input is delivered; pinned by server/test-db/artifact-version-store.test.ts, server/test-db/artifact-grant.test.ts and server/test-db/job-store.attachment-manifest.test.ts'],
    [/^server\/src\/db\/task-wait-store\.ts$/, ['subtasks'], 'the durable wait store: the subtasks phase makes a coordinator wait for two tasks; also pinned by server/test-db/mcp.tools-write.test.ts and server/test-db/agent-reply-delivery.test.ts'],
    [/^server\/src\/db\/request-result-store\.ts$/, NONE, 'the result submission store: called only by the submit routes, which no jobs phase calls; pinned by server/test-db/request-result.test.ts'],
    [/^server\/src\/attachments\/(attachment-collector|attachment-store|attachment-rows)\.ts$/, FULL, 'the attachment sweep every board runs over the shared object store'],
    [/^server\/src\/routes\/(auth|auth-onboarding|auth-shared|health|executor-fields|executor-names|helpers|route-guards|plan-limit|env|workspace|org-executors|operation-receipts|ingest|stats|connections|onboarding-setup|provider-setup)\.ts$/, FULL, 'routes the lane fixture, the driver or a runner calls in every phase; the provider setup writes the default executor every launch resolves'],
    // Registration runs at boot: a route file whose plugin body calls something besides declaring routes (pinned by the test).
    [/^server\/src\/routes\/(skills|skills-store|subagents|org-subagents|version|webhook|attachments|notification-subscriptions|operator|org-export|repos|connection-credential|provider-connections-verify|provider-connections|provider-connections-shared|provider-connections-lifecycle)\.ts$/, FULL, 'registration does work at every boot'],
    // Called by named phases only.
    [/^server\/src\/db\/connection-store\.ts$/, ['question-round-trip'], 'connections: one phase seeds one and binds it to a task'],
    [/^server\/src\/(routes|db)\/agent-title\.ts$/, ['tool-isolation', 'question-round-trip'], 'the task title helper'],
    [/^server\/src\/routes\/workflows\.ts$/, NONE, 'workflow definitions: no phase calls them'],
    [/^server\/src\/skills\//, ['pinned-skills'], 'stored-skill bundles, read only when a skill is published'],
    [/^server\/src\/(oauth\/|attachments\/upload-capability-store\.ts$)/, ['mcp'], 'the MCP OAuth server and the sweep only an MCP board starts'],
    // Not called by any jobs phase.
    [/^server\/src\/(commerce\/|db\/commerce-|routes\/commerce\.ts$)/, NONE, 'commerce, off unless COMMERCE_ENABLED, which no lane sets; not called by any jobs phase'],
    [/^server\/src\/(routes\/(org-members|org-retention|org-delegation|audit|tokens|operator-driver-credentials|operator-invites|integrations|integration-catalog|attachment-uploads|attachment-ingest)\.ts|db\/org-delegation\.ts|db\/org-export\.ts|attachments\/(name|sniff)\.ts)$/, NONE, 'settings, admin and dashboard routes; not called by any jobs phase'],
    [/^server\/src\/(db\/agents\/|agents\/|routes\/agents?(-input|-connections|-tokens|-triggers|-invoke-input)?\.ts$)/, ['agent-action'], 'saved agents, their tokens and the invoke funnel: the agent-action phase creates an agent, mints its token and invokes it; delegated connections and comment triggers are not run by any phase; pinned by server/test/routes.agent-triggers.test.ts, server/test-db/agent-trigger-store.test.ts, server/test/routes.agents.test.ts, server/test/routes.agent-invoke.test.ts, server/test-db/agent-store.test.ts, server/test-db/agent-bot.test.ts and server/test-db/agent-invoke.test.ts'],
    [/^server\/src\/gateway\/routes\/(connection-route|jira|linear)\.ts$/, ['claude-gateway', 'question-round-trip'], 'the gateway tracker routes the helpers call'],
    [/^scripts\/(fake-tracker-endpoint|lane-seed-connection)\.mjs$/, ['question-round-trip'], 'the tracker stand-in and the connection seed'],
    [/^(server\/src\/gateway\/.+\.ts|scripts\/lanes\/jobs\/claude-gateway\.sh)$/, ['claude-gateway'], 'the Claude Code model route'],
    [/^server\/src\/gateway\//, NONE, 'gateway files outside the TypeScript sources, started by every lane run; the claude-gateway phase is the one that exercises them'],
    [/^server\/src\/seed\//, NONE, 'synthetic data command line, not called by any jobs phase'],

    // --- docker executor, specific concerns ------------------------------------------------------
    [/^driver\/src\/(drain|loop\/loop-adopt|loop\/loop-reclaim|loop\/loop-fence|loop\/loop-lease|loop\/loop-race|loop\/loop-start-commit|loop\/loop-source|loop\/loop-source-watch|loop\/loop-source-scan|start-pin|adopt-skeleton|task-restore|board\/reclaim-calls|kill-ledger|kill-report|loop\/loop-ledger|cause-names|operation-ledger)\.ts$/, RECOVERY, 'adoption and takeover'],
    [/^driver\/src\/scripts\/(checkpoint\.cjs|checkpoint-restore\.cjs|binding-write\.sh|operation-ledger\.cjs|source-scan\.cjs)$/, [...RECOVERY, 'driver'], 'checkpoints and the ledger'],
    [/^driver\/src\/(supervisor-contract|supervisor\/supervisor-plan|supervisor\/supervised-steps|step-control|control-channel|docker\/docker-mailbox|docker\/docker-group|docker\/docker-group-probe|group-watch|termination|startup-cause)\.ts$/, ['driver', ...RECOVERY], 'task supervisor protocol'],
    [/^driver\/src\/(run-deadline|docker\/docker-run-timers|timeout-note)\.ts$/, ['run-deadline'], 'run deadline'],
    [/^driver\/src\/(services\/services|loop\/loop-services|services\/service-restart)\.ts$/, ['services', 'node-disruption'], 'service containers'],
    [/^driver\/src\/scripts\/service-generation-(bump|probe)\.sh$/, ['services'], 'service generation'],
    [/^driver\/src\/(reaper|transcript\/reaper-export|docker\/docker-reaper|docker\/docker-volume-export)\.ts$/, ['orphan-reaper', 'driver-kill', 'capacity'], 'container reaper'],
    [/^driver\/src\/(review\/review|review\/review-[a-z-]+|runner-plan\/review-step|runner-plan\/review-gateway|loop\/loop-review)\.ts$/, ['review'], 'reviewer'],
    [/^driver\/src\/scripts\/(review-[a-z-]+\.(cjs|sh)|git-review-snapshot\.cjs)$/, ['review'], 'reviewer'],
    [/^driver\/src\/(connection-control|loop\/loop-connection)\.ts$/, ['driver', 'cooperative-stop'], 'runtime connection requirement'],
    [/^driver\/src\/activity\.ts$/, ['driver'], 'the activity line of a live run'],
    [/^driver\/src\/(artifact-control|loop\/loop-artifact)\.ts$/, ['driver'], 'artifact publish from a run'],
    [/^driver\/src\/(question-control|question-validation|loop\/loop-questions)\.ts$/, ['ask-user-question', 'question-round-trip'], 'questions'],
    [/^driver\/src\/(skill-inputs\.ts|scripts\/skill-install\.cjs|board\/board-skills\.ts)$/, ['driver', 'pinned-skills'], 'pinned skill delivery'],
    [/^driver\/src\/(input-control\.ts|supervisor\/task-inputs\.ts|loop\/loop-inputs\.ts|scripts\/attachment-(?:fetch|extract)\.cjs)$/, ['driver', 'pinned-skills'], 'task input and pinned skill delivery'],
    [/^scripts\/lane-skills\.mjs$/, ['pinned-skills'], 'the pinned-skills phase publisher'],
    [/^driver\/src\/(publish\/publish|publish\/publish-[a-z]+|loop\/loop-publish(-retry)?|loop\/loop-pr-operation)\.ts$/, ['driver', 'driver-kill', 'compose-driver'], 'publish'],
    [/^driver\/src\/scripts\/(pr-summary|merge-conflict-probe)\.cjs$/, ['driver'], 'publish helpers'],
    [/^driver\/src\/(loop\/loop-gates|loop\/loop-gate-pass|loop\/loop-finish|loop\/loop-run-control|gates\/gate-manager|loop\/loop-no-change|gates\/gates|gates\/gate-cause|docker\/docker-gate|loop\/loop-agentless|loop\/loop-phase|loop\/loop-phase-checkpoints|loop\/gate-reuse|loop\/gate-settled|gates\/gate-record|gates\/gate-excerpt|gates\/gate-identity|gates\/gate-admission|gates\/gate-request|board\/board-phase-checkpoints|board\/board-gate-runs|dockerd-loss|tools|tool-control)\.ts$/, ['driver', 'finish-gate'], 'gates and phases'],
    [/^driver\/src\/gates\/gate-result\.ts$/, ['driver'], 'gates'],
    [/^driver\/src\/scripts\/gate-(loop|shell|github)\.sh$/, ['driver'], 'gates'],
    [/^driver\/src\/(docker\/docker-task-volume|docker\/docker-source-volume|task-volume|source-identity|source-scan|source-wait)\.ts$/, ['driver', 'capacity', 'pinned-skills', ...RECOVERY], 'task volume'],
    [/^driver\/src\/(docker\/docker-close-read|model-usage|close-read|docker\/docker-teardown|loop\/loop-conclusion|loop\/loop-post-run)\.ts$/, ['driver', ...RECOVERY], 'task conclusion'],
    [/^driver\/src\/(master-prompt|continuation|transcript\/transcript-export|loop\/loop-export|export-control|evidence-policy|supervisor\/helper-receipts|verdict-budget|loop\/loop-verdict|loop\/loop-attempt|loop\/loop-launch|loop\/loop-handover|telemetry-config)\.ts$/, ['driver', 'cooperative-stop'], 'agent run and its readout'],
    [/^driver\/src\/scripts\/(claude-export|claude-turns|opencode-cache-probe|opencode-readout)\.cjs$/, ['cooperative-stop', 'tool-isolation'], 'agent transcript readout'],
    [/^driver\/src\/scripts\/helper-noop\.cjs$/, ['driver'], 'helper receipts'],
    [/^driver\/src\/(board\/board|board\/board-[a-z-]+|board-credential|poll|board\/artifact-calls|artifact-upload|driver-metrics|otel|otel-register|log|timing|child-env|otel-scrub|otel-idle|lifecycle-span|shutdown)\.ts$/, ['board', 'driver'], 'board client'],
    // The kubernetes executor: scripts/test-k8s.sh covers it, the docker lane never loads it.
    [/^driver\/src\/k8s\/k8s-[a-z-]+\.ts$/, NONE, 'kubernetes executor, covered by test:k8s'],
    // A docker class's daemon sidecar: kubernetes only, the docker executor refuses a docker class at boot.
    [/^driver\/src\/scripts\/dockerd-start\.sh$/, NONE, 'the dockerd sidecar start script, kubernetes only'],

    // --- runner images ------------------------------------------------------------------------------
    [/^docker\/(claude-executor|opencode-executor)\/(stop-hook\.cjs|stop-plugin\/.*)$/, ['cooperative-stop'], 'cooperative stop'],
    [/^docker\/(claude|opencode)-executor\/test\.sh$/, ['image-checks'], 'executor image checks'],
    [/^scripts\/npm-image-check\.sh$/, ['image-checks'], 'the npm check both executor image checks run'],
    [/^docker\/claude-executor\/(Dockerfile|entrypoint\.sh|claude-bridge\.cjs|claude-progress\.cjs|repo-skills\.cjs|turn-context-hook\.cjs|finish-hook\.cjs|managed-settings\.json|claude-home\/.*)$/, [...REAL, 'image-checks', 'claude-gateway'], 'claude-executor image'],
    [/^docker\/opencode-executor\/(Dockerfile|entrypoint\.sh|rate-limit-watch\.cjs|auth-refusal-tail\.cjs|otel-credential\.cjs|otel\.json|opencode-home\/.*)$/, ['cooperative-stop', 'tool-isolation', 'credential-canary', 'image-checks', 'repo-skills', 'pinned-skills', 'finish-gate'], 'opencode-executor image'],
    [/^docker\/executor-common\//, [...REAL, 'image-checks'], 'files both executor images copy in'],
    [/^docker\/tool-isolation-checks\.sh$/, ['tool-isolation'], 'tool isolation'],
    [/^docker\/read-only-run-checks\.sh$/, ['image-checks'], 'the read-only run checks both executor image checks source'],
    [/^docker\/key-cli-probe\.cjs$/, ['image-checks'], 'the real-CLI relay key probe both executor image checks run'],
    [/^docker\/subtask-source-checks\.sh$/, ['image-checks'], 'the subtask source checks both executor image checks source'],
    [/^docker\/skills\/factory-task-title\//, ['tool-isolation', 'question-round-trip'], 'task title helper and skill'],
    [/^docker\/skills\/factory-(jira|linear)\//, ['tool-isolation', 'question-round-trip', 'credential-canary'], 'tracker helpers the connection round trip runs, and the canary probes'],
    [/^docker\/skills\//, ['tool-isolation'], 'skill helper scripts'],
    [/^plugins\/dev-toolkit\//, ['tool-isolation', 'image-checks'], 'the toolkit both runner images bake'],
    [/^docker\/(Dockerfile|driver\.Dockerfile)$/, ['compose-driver'], 'the deployed and compose images'],
    [/^docker\/skills\/factory-review\//, ['review'], 'reviewer prompt'],
    [/^docker\/skills\//, NONE, 'agent prompt text, pinned by unit tests; no lane runs it'],
    [/^docker\/(claude-executor|opencode-executor)\/(README\.md|test\.sh)$/, NONE, 'image documentation and self-test'],
    [/^docker\/otel-collector\.yaml$/, NONE, 'collector config, not loaded by the lane'],
    [/^docker\/dev-runner\/Dockerfile$/, NONE, 'the .bellows.yaml gate image, not loaded by the lane'],

    // --- scripts --------------------------------------------------------------------------------
    [/^scripts\/fake-model-endpoint\.mjs$/, [...REAL, 'claude-gateway', 'subtasks'], 'scripted model endpoint'],
    [/^scripts\/tool-seam-lane\.mjs$/, ['tool-isolation'], 'tool isolation seam verdicts'],
    [/^scripts\/credential-canary\.(mjs|ratchet)$/, ['credential-canary'], 'the credential canary and its ratchet'],
    [/^scripts\/lane-capacity-samples\.mjs$/, ['capacity'], 'capacity verdict'],
    [/^scripts\/acceptance-[a-z-]+\.(mjs|sh)$/, ['acceptance', 'subtasks'], 'failure-matrix acceptance helpers; the kind subtasks phase reads a task tree through acceptance-job.mjs'],
    [/^scripts\/k8s-stub\.sh$/, ['acceptance'], 'the stub agent the docker acceptance phase builds and runs'],
    [/^scripts\/(test-k8s\.sh|kind-cluster[a-z-]*\.(sh|yaml)|k8s-[a-z-]+\.(mjs|sh)|bench-summary\.mjs|release\.sh|lint-changed\.sh|test-changed\.mjs|spawn-inputs\.mjs|import-(edges|graph)\.mjs|import-graph-budget\.json|gate-jq\.sh|pin-digests\.sh|spec-realize\.mjs|plugin-dist\.sh)$/, NONE, 'not part of the docker lane'],

    [/^(docker-compose\.yml|package\.json|package-lock\.json|tsconfig(\.base)?\.json|VERSION|Makefile|\.dockerignore)$/, FULL, 'what the lane builds and boots'],

    // --- outside the lane's inputs ----------------------------------------------------------------
    [/^e2e\/stub-idp\.mjs$/, ['mcp'], 'the mcp phase signs its member in through it'],
    [/^(web|e2e|docs|site|charts|lint|cli|plugins|\.github|\.claude|\.claude-plugin|\.opencode|\.factory)\//, NONE, 'not executed by the docker lane'],
    [/(^|\/)(test|test-db)\//, NONE, 'unit and integration tests'],
    [/^[^/]+\.(md|json|yaml|yml|ts|config\.ts)$|^(LICENSE|VERSION|Makefile|\.[a-z]+)$/, NONE, 'repo-level config and documents'],
];

export function classify(files) {
    const decisions = [];
    const phases = new Set();
    let full = false;
    for (const file of files) {
        const rule = RULES.find(([pattern]) => pattern.test(file));
        if (!rule) {
            full = true;
            decisions.push({ file, result: FULL, reason: 'unmapped path', unmapped: true });
            continue;
        }
        const [, result, reason] = rule;
        decisions.push({ file, result, reason, unmapped: false });
        if (result === FULL) full = true;
        else if (result !== NONE) for (const phase of result) phases.add(phase);
    }
    const selected = full ? FULL : PHASES.filter((phase) => phases.has(phase));
    return { selected, decisions };
}

function changedFiles(base) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);
    // From the merge base, so a branch behind <base> is not charged with <base>'s newer commits.
    const [mergeBase] = git('merge-base', base, 'HEAD');
    return [...new Set([...git('diff', '--no-renames', '--name-only', mergeBase), ...git('ls-files', '--others', '--exclude-standard')])];
}

function main(argv) {
    const json = argv.includes('--json');
    const args = argv.filter((arg) => arg !== '--json');
    let files;
    if (args[0] === '--files') files = readFileSync(0, 'utf8').split('\n').filter(Boolean);
    else if (args.length === 1) files = changedFiles(args[0]);
    else {
        console.error('usage: test-jobs-changed.mjs <base> | --files [--json]');
        return 2;
    }
    const { selected, decisions } = classify(files);
    if (json) {
        process.stdout.write(`${JSON.stringify({ selected, decisions })}\n`);
        return 0;
    }
    for (const { file, result, reason } of decisions) {
        const target = Array.isArray(result) ? result.join(',') : result;
        console.error(`[changed] ${file} -> ${target} (${reason})`);
    }
    if (files.length === 0) console.error('[changed] no changed files');
    else if (selected === FULL) console.error('[changed] full lane');
    else if (selected.length === 0) console.error('[changed] no changed file is executed by this lane');
    else console.error(`[changed] phases: ${selected.join(',')}`);
    process.stdout.write(selected === FULL ? 'full' : selected.join(','));
    return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    process.exitCode = main(process.argv.slice(2));
}
