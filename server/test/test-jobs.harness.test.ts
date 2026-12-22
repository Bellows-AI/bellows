import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readLaneScript } from './fixtures/lane-script.js';

/*
 * The jobs harness (scripts/test-jobs.sh) only runs where a docker daemon lives, so nothing in
 * `npm test` executes it — which is how it rotted against the board: six checks kept calling the
 * /resume route the follow-up rework removed, and the teardown sweeps counted every factory.job
 * container on the daemon. These pins are the bytes the harness must carry to stay on the board's
 * HTTP contract (docs/jobs.md: every resumed claim is a follow-up now; there is no park resume)
 * and to stay scoped to the jobs this run created, the same file-pinning the executor-image
 * suites do for bytes that only ship in a container.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = readLaneScript('scripts/test-jobs.sh');

describe('the test-jobs harness', () => {
    // The offline board reads a plan over git from the smoke origin (REPO_CLONE_BASE): the daemon is up and
    // published to loopback before any board boots, and every offline board is handed the base.
    it('boots every offline board against the loopback-published origin', () => {
        const origin = SCRIPT.indexOf('docker run -d --name "$ORIGIN_NAME"');
        // A fixed host port: native Linux docker re-allocates an ephemeral one on every network connect or
        // disconnect (the compose-driver phase does both), leaving the boards' PLAN_BASE on a dead port.
        expect(SCRIPT).toContain('ORIGIN_PORT=$((PORT + 6))');
        expect(SCRIPT.slice(origin, origin + 120)).toContain('-p "127.0.0.1:$ORIGIN_PORT:8080"');
        expect(SCRIPT).not.toContain('127.0.0.1::8080');
        expect(SCRIPT).toContain('docker port "$ORIGIN_NAME" 8080/tcp');
        expect(origin).toBeLessThan(SCRIPT.indexOf('\nstart_open_board\n'));
        expect(SCRIPT.match(/REPO_CLONE_BASE="\$PLAN_BASE"/g)).toHaveLength(6);
        // The agent-action board (the sixth) is a second AUTH_MODE=github board on its own port, on the same origin.
        const agentBoard = readLaneScript('scripts/lanes/jobs/agent-action.sh');
        expect(agentBoard).toContain('PORT="$AGENT_PORT"');
        expect(agentBoard).toContain('REPO_CLONE_BASE="$PLAN_BASE"');
        expect(SCRIPT).not.toContain('ORG_WORKSPACE_ROOT');
        expect(SCRIPT).not.toContain('.origins');
    });

    it('serves the smoke origin over smart HTTP behind a gateway the lane starts', () => {
        const driverLanes = ['run-deadline', 'orphan-reaper']
            .map((n) => readLaneScript(`scripts/lanes/jobs/${n}.sh`))
            .join('\n');
        expect(driverLanes.match(/GATEWAY_URL=/g)).toHaveLength(3);
        expect(SCRIPT).toContain('"127.0.0.1:$ORIGIN_PORT:8080"');
        expect(SCRIPT).toContain('lane-git-origin.mjs');
        expect(SCRIPT).not.toContain('git daemon');
        expect(SCRIPT).not.toContain('9418');
        expect(SCRIPT).toContain('CLONE_BASE="https://github.com"');
        expect(SCRIPT).toContain('PLAN_BASE="http://127.0.0.1:');
        expect(SCRIPT.indexOf('node server/dist/gateway/index.js')).toBeGreaterThan(-1);
        expect(SCRIPT.indexOf('\nstart_gateway\n')).toBeLessThan(SCRIPT.indexOf('\nstart_driver "'));
        expect(SCRIPT).toContain('GITHUB_API_URL="http://127.0.0.1:$ORIGIN_PORT"');
        expect(SCRIPT).toContain('GATEWAY_GIT_BASE_URL="http://127.0.0.1:$ORIGIN_PORT"');
        expect(SCRIPT).toContain('update organization set installation_id = 10000000000 + abs(hashtext(id)::bigint)');
        expect(SCRIPT.match(/REPO_CLONE_BASE="\$PLAN_BASE"/g)).toHaveLength(6);
        // Every lane driver that clones through the supervisor's rewrite is told the gateway.
        const lines = SCRIPT.split('\n');
        lines.forEach((line, i) => {
            if (!line.includes('REPO_CLONE_BASE="$CLONE_BASE"')) return;
            expect(lines.slice(i, i + 5).join('\n'), line).toContain('GATEWAY_URL=');
        });
    });

    it('asserts the publish push went through the gateway', () => {
        const kill = readLaneScript('scripts/lanes/jobs/driver-kill.sh');
        expect(kill).toContain("'k5: the publish push reached the origin through the gateway'");
        expect(kill).toContain('POST /factory-smoke/demo.git/git-receive-pack minted');
        expect(kill).toContain('.lane-origin.log');
        expect(kill).toContain('k5_minted_before');
        expect(kill).toContain("*[!0-9]* | '') k5_minted='?' ;;");
        expect(readLaneScript('scripts/lanes/jobs/compose-driver.sh')).toContain(
            '-e GATEWAY_URL="http://host.docker.internal:$GATEWAY_PORT"'
        );
    });

    it('wires the kind origin and publish check through the gateway', () => {
        const [k8s, takeover, services] = [
            'scripts/test-k8s.sh',
            'scripts/lanes/k8s/takeover.sh',
            'scripts/lanes/k8s/services.sh',
        ].map((path) => readFileSync(join(ROOT, path), 'utf8'));
        for (const text of [k8s, takeover, services]) {
            expect(text).not.toContain('9418');
            expect(text).not.toContain('git daemon');
        }
        expect(k8s).toContain('exec node /usr/local/bin/lane-git-origin.mjs --root /origins --port 8080');
        expect(k8s).toContain('gateway.gitBaseUrl=http://$RELEASE-origin:8080');
        expect(k8s).toContain('update organization set installation_id = 4242');
        expect(k8s).not.toContain('origin-egress');
        expect(takeover).toContain("'t2: the publish push reached the origin through the gateway'");
        expect(takeover).toContain('POST /factory-smoke/demo.git/git-receive-pack minted');
        // An unread count is never a push that was seen.
        expect(takeover).toContain("case \"$1$2\" in *[!0-9]* | '') printf '?' ;;");
        expect(takeover).toContain("*[!0-9]* | 0) bad 't2: the publish push reached the origin through the gateway'");
    });

    it('pins the open board mode instead of inheriting a developer or compose auth mode', () => {
        // The keys ride the board launch (docs/secrets.md); the expansion is split so no lint reads it as a template.
        const keys = ['"$', '{SECRET_STORE_ENV[@]}"'].join('');
        const bind = ['"$', '{LANE_BOARD_BIND[@]}"'].join('');
        expect(SCRIPT).toContain(`env ${keys} AUTH_MODE=none DATABASE_URL="$DATABASE_URL" PORT="$PORT" ${bind} \\\n`);
    });

    // /api/health answers while the migrations still run; the truncate needs the schema they create.
    it('waits for the migrated board, not the live one, before it touches the schema', () => {
        const boot = SCRIPT.slice(0, SCRIPT.indexOf("-c 'truncate job, workflow cascade'"));
        expect(boot).toContain('[ "$(status "$(api GET /api/ready)")" = \'200\' ]');
        expect(boot).not.toContain('api GET /api/health)")" = \'200\'');
    });

    // job_question and the batch tables reference job: a plain truncate of a named list is refused
    // by postgres the day a migration adds a referencing table, which is how the harness broke.
    it('empties every table that references a job, not a list that rots', () => {
        expect(SCRIPT).toContain("-c 'truncate job, workflow cascade'");
        expect(SCRIPT).not.toMatch(/truncate job, workflow, /);
    });

    // The route is gone from the board (404 Route not found); the claim's resumeSessionId has no
    // slash, so the legitimate field assertion cannot trip this.
    it('scripts/ holds no reference to the removed /resume route', () => {
        for (const entry of readdirSync(join(ROOT, 'scripts'), { withFileTypes: true, recursive: true })) {
            if (!entry.isFile()) continue;
            expect(readFileSync(join(entry.parentPath, entry.name), 'utf8')).not.toContain('/resume');
        }
    });

    it('the stop block exercises the follow-up contract', () => {
        expect(SCRIPT).toContain('202 POST "/api/jobs/$park_id/stop"');
        expect(SCRIPT).toContain('200 POST "/api/jobs/$park_id/suspend"');
        expect(SCRIPT).toContain("'a stopped job is not offered'");
        expect(SCRIPT).toContain('POST "/api/jobs/$park_id/follow-up"');
        expect(SCRIPT).not.toMatch(/standby|remoteSessionId/);
        expect(SCRIPT).toContain('resumeSessionId "$PARKED_SESSION"');
        expect(SCRIPT).toContain('followUp true');
        expect(SCRIPT).toContain('attempts 0');
    });

    it('the retry block exercises the no-session retry contract (issue #326)', () => {
        expect(SCRIPT).toContain('409 POST "/api/jobs/$retry_id/retry"');
        expect(SCRIPT).toContain('api POST "/api/jobs/$retry2_id/follow-up"');
        expect(SCRIPT).toContain('POST "/api/jobs/$retry_id/retry"');
        expect(SCRIPT).toContain('rootJobId "$retry_id"');
        expect(SCRIPT).toContain("resumeSessionId ''");
        expect(SCRIPT).toContain('followUp false');
    });

    it('truncates the queue and the workflow table before the board checks', () => {
        expect(SCRIPT.indexOf("-c 'truncate job, workflow cascade'")).toBeLessThan(
            SCRIPT.indexOf("expect_status 'stores the task-selectable executors'")
        );
    });

    it('the truncate must succeed before the queue checks run', () => {
        // Every warm-up that answered 201 queued a real job, and the truncate is the only cleanup:
        // run unchecked, a failed truncate leaves those rows — and the seeded workflow — in place,
        // and the claim checks below then fail with queue or lease symptoms instead of naming the
        // fixture as the cause. A failed truncate stops the harness.
        expect(SCRIPT).toMatch(/truncate job, workflow cascade' >\/dev\/null 2>&1 \|\| \{/);
        expect(SCRIPT).toContain("echo 'test-jobs: could not truncate job, workflow'");
    });

    // POST /api/jobs refuses a create whose repo the board does not track — every check from 'queues a
    // job' failed with UNKNOWN_REPO until the harness seeded one. Offline, the tracked list is the
    // stored sessions' repos, so the fixture is one session_branch row.
    it('tracks the fixture repository for the stand-in member before the first task', () => {
        const firstTask = SCRIPT.indexOf("create_job 'board only'");
        const seeded = SCRIPT.indexOf('insert into session_branch (org_id, agent, session_id, repo, branch');
        expect(SCRIPT).toContain('member="$(body "$(api GET /api/auth/me)")"');
        expect(seeded).toBeGreaterThan(-1);
        expect(seeded).toBeLessThan(firstTask);
        expect(SCRIPT).toContain('git init -q --bare -b main "/origins/$1.git"');
        expect(SCRIPT.indexOf('docker run -d --name "$ORIGIN_NAME"')).toBeLessThan(firstTask);
    });

    it('every task the harness means to queue names the fixture repository', () => {
        expect(SCRIPT).toContain('repo: process.argv[4]');
        // The fourth argv slot of create_job's one node call is the fixture repository.
        expect(SCRIPT).toMatch(/process\.argv\[4\],.*" "\$SMOKE_REPO"\)"$/m);
        // A single-quoted body cannot carry $SMOKE_REPO: only the bodies meant to be refused before
        // the repository is read (an empty command, the unauthenticated and worker-token creates).
        const literal = [...SCRIPT.matchAll(/POST \/api\/jobs '(\{"command":[^']*\})'/g)].map((m) => m[1]);
        expect(literal.sort()).toEqual(['{"command":""}', '{"command":"echo hi"}', '{"command":"rm -rf /"}']);
    });

    it('serves the origin to the runners from a volume it provisions before the first driver', () => {
        expect(SCRIPT).toContain('workspace_path="$(field "$fu_claim" workspacePath)"');
        expect(SCRIPT).toContain('[ "$workspace_path" = "$member_path" ]');
        expect(SCRIPT).toContain('docker volume create "$ORIGIN_VOLUME"');
        // uid 1000: the user every runner, sync and gate container writes as, so a publish can push.
        expect(SCRIPT).toContain('chown 1000:1000 /origins /origins/');
        expect(SCRIPT.indexOf('docker volume create "$ORIGIN_VOLUME"')).toBeLessThan(
            SCRIPT.indexOf('start_driver "$IMAGE_OK"')
        );
    });

    // The driver runs the startup sync in the job's executor image with `--entrypoint node`, so a
    // bare alpine stub cannot sync the checkout every task now has.
    it("the stub runners stand on node and git as the executor images' uid-1000 user", () => {
        const base = readFileSync(join(ROOT, 'scripts/stub-runner.Dockerfile'), 'utf8');
        expect(base).toContain('FROM mirror.gcr.io/library/node:24-alpine\n');
        expect(base).toMatch(/^RUN apk add --no-cache git /m);
        expect(base.trimEnd().endsWith('USER node')).toBe(true);
        expect(SCRIPT).toContain('docker build -q -t "$IMAGE_BASE" -f "$work/stub-runner.Dockerfile" "$work"');
        for (const file of [
            '"$work/Dockerfile.ok"',
            '"$work/Dockerfile.fail"',
            '"$work/run/Dockerfile"',
            '"$work/acc/Dockerfile"',
        ]) {
            const line = SCRIPT.split('\n').find((l) => l.includes(`>${file}`)) ?? '';
            expect(line).toMatch(/^printf 'FROM %s\\n/);
            expect(line).toContain(`"$IMAGE_BASE" >${file}`);
        }
        expect(SCRIPT).toContain(
            'docker image rm -f "$IMAGE_OK" "$IMAGE_FAIL" "$IMAGE_SVC" "$IMAGE_RUN" "$IMAGE_REVIEW" "$IMAGE_ACC" "$IMAGE_FINISH-claude" "$IMAGE_FINISH-opencode" "$IMAGE_BASE"'
        );
    });

    // The services readout reads the task worktree, which the sync branches from origin/main.
    it('the .bellows.yaml fixture is committed to the origin, not dropped into the clone', () => {
        expect(SCRIPT).toContain('git -C /tmp/tree push -q origin HEAD:main');
        expect(SCRIPT).not.toContain('/demo/.bellows.yaml');
    });

    // docker-compose.yml requires DRIVER_CREDENTIAL_SHA256 for the dashboard, and compose interpolates the
    // whole file on every call (on ubuntu-latest even `exec`): with no .env (a worktree, CI) the
    // postgres start and the driver build were refused.
    it('every compose call goes through the helper that can interpolate the compose file', () => {
        expect(SCRIPT).toContain(
            'compose() { DRIVER_CREDENTIAL_SHA256="$COMPOSE_CREDENTIAL_SHA256" SECRETS_ENV_FILE="$SECRETS_ENV_FILE_PATH" docker compose "$@"; }'
        );
        const code = SCRIPT.split('\n').filter((l) => !l.trimStart().startsWith('#'));
        expect(code.filter((l) => l.includes('docker compose'))).toEqual([
            'compose() { DRIVER_CREDENTIAL_SHA256="$COMPOSE_CREDENTIAL_SHA256" SECRETS_ENV_FILE="$SECRETS_ENV_FILE_PATH" docker compose "$@"; }',
        ]);
        expect(SCRIPT).toContain('compose -p "$COMPOSE_PROJECT" build driver');
        expect(SCRIPT).toContain('    -e DRIVER_CREDENTIAL= \\\n');
    });

    // The auth phase takes the open board down; the question round trip after it queues on $BASE.
    it('the open board is back up before the phases that follow the auth one', () => {
        const restart = SCRIPT.indexOf('start_open_board\n', SCRIPT.indexOf("ok 'a worker token cannot queue a job'"));
        expect(restart).toBeGreaterThan(SCRIPT.indexOf("ok 'a worker token cannot queue a job'"));
        expect(restart).toBeLessThan(SCRIPT.lastIndexOf('ask_roundtrip_lane'));
    });

    // The pinned-skills phase runs its own authenticated board on the same port; the open board follows it.
    it('the open board is back up after the pinned-skills phase, before the phases that follow it', () => {
        const phase = SCRIPT.indexOf('begin_phase pinned-skills');
        const restart = SCRIPT.indexOf('start_open_board\n', phase);
        expect(restart).toBeGreaterThan(SCRIPT.indexOf('pinned_skills_lane\n', phase));
        expect(restart).toBeLessThan(SCRIPT.indexOf('begin_phase mcp'));
    });

    // The bridge the claude entrypoint execs refuses any argv not ending in `-p <prompt>`.
    it('the real-claude lanes pass the prompt last, as the driver does', () => {
        expect(SCRIPT).toContain(
            "--dangerously-skip-permissions --model fake-model\n            -p 'touch the step markers')"
        );
        expect(SCRIPT).toContain("--dangerously-skip-permissions --model fake-model -p 'ask which colour' >");
        expect(SCRIPT).not.toMatch(/"\$image" -p '/);
    });

    // opencode's abort exit is the entrypoint's to map (docker/opencode-executor/entrypoint.sh):
    // both CLIs exit 0 after a Stop, and never by the timeout.
    it('the cooperative-Stop lane wants exit 0 from both CLIs', () => {
        expect(SCRIPT).toContain('if [ "$status" = 0 ]; then\n        ok "$cli exits on its own after the stop"');
        expect(SCRIPT).not.toContain('want_exit');
    });

    // The opencode message is the turn context, then the prompt: the stub's final line.
    it('the opencode check reads the prompt off the message end, not the argv head', () => {
        expect(SCRIPT).not.toContain("'run --agent factory opencode prompt'");
        expect(SCRIPT).toContain('[ "$oc_last" = \'opencode prompt\' ]');
    });

    it('the leftover checks are scoped to the jobs this run created', () => {
        // create_job runs inside a command-substitution subshell, so an assignment there would be
        // thrown away — the ids have to survive through the $work tempdir file the sweep reads.
        expect(SCRIPT).toContain('printf \'%s\\n\' "$id" >>"$work/created-jobs"');
        expect(SCRIPT).toContain('for job in $(cat "$work/created-jobs" 2>/dev/null)');
        expect(SCRIPT).toContain('--filter "label=factory.job=$job"');
        expect(SCRIPT).toContain('--filter "name=factory-job-$job-"');
        // The negatives guard the historical daemon-global forms this fix removed; a differently
        // written global sweep would need its own pin.
        expect(SCRIPT).not.toContain('--filter label=factory.job ');
        expect(SCRIPT).not.toContain('--filter name=factory-job- ');
    });

    // Issue #796: the node-disruption recovery pinned offline, on a real driver and real containers.
    it('the node-disruption phase kills and drains a real driver mid-run, then adopts its runner', () => {
        const start = SCRIPT.indexOf("echo '# node disruption'");
        expect(start).toBeGreaterThan(SCRIPT.indexOf("echo '# orphan reaper'"));
        expect(start).toBeLessThan(SCRIPT.indexOf("echo '# acceptance"));
        const phase = SCRIPT.slice(start, SCRIPT.indexOf("echo '# acceptance"));
        // The helpers both recovery phases use sit at file scope.
        expect(SCRIPT).toContain('--filter "label=factory.claim-seq=1"');
        expect(phase).toContain('kill -9 "$driver_pid"');
        expect(phase).toContain('kill -TERM "$driver_pid"');
        expect(phase).toContain('DRIVER_HANDOVER_MS=2000');
        expect(SCRIPT).toContain("TOOK_OVER='took over the running agent of claim 1, whose driver was lost'");
        expect(phase).toContain('grep -qF "job $killed: $TOOK_OVER"');
        expect(phase).toContain('supervisor_served "$drained" 60');
        // The lane drivers shorten the takeover grace and the drain, so a waited-out bound or a
        // stuck run costs seconds, not minutes, and a run that never settles dumps its containers.
        expect(SCRIPT).toContain(`DRIVER_REBIND_GRACE_MS="$\{LANE_REBIND_GRACE_MS:-20000}"`);
        expect(SCRIPT).toContain(`DRIVER_HANDOVER_MS="$\{LANE_HANDOVER_MS:-5000}"`);
        expect(SCRIPT).toMatch(/done\n {4}dump_stall "\$id"\n/);
        expect(SCRIPT).toContain("'supervisor: stopped serving the steps'");
        expect(SCRIPT).toContain("ADOPTED='adopted the finished runner of claim 1, whose driver was lost'");
        // The refunded attempt and the interruption rows are asserted on the real store, not here.
        expect(phase).toContain('server/test-db/lane-rows.node-disruption.test.ts');
    });

    // Issue #829: the recovery waits are the derived bound plus a margin, not the longest bound a
    // default lease could ever produce (the old 150 s outlasted the lane's 30 s orphan bound five times).
    it('the recovery waits derive from the lane lease, and a taken-over agent is awaited the same bound', () => {
        expect(SCRIPT).toContain('LANE_LEASE_S=10');
        expect(SCRIPT).toContain('DRIVER_LEASE_SECONDS="$LANE_LEASE_S"');
        expect(SCRIPT).toMatch(
            /\nADOPT_S=\$\(\(LANE_ORPHAN_S \+ LANE_LEASE_S \+ \$\{LANE_REBIND_GRACE_MS:-20000\} \/ 1000 \+ LANE_MARGIN_S\)\)\n/
        );
        expect(SCRIPT).toContain('LANE_ORPHAN_S=30');
        expect(SCRIPT).not.toContain('ADOPT_S=150');
        const adopt = SCRIPT.match(/LANE_MARGIN_S=(\d+)/);
        expect(Number(adopt?.[1])).toBeLessThanOrEqual(40);
        expect(SCRIPT).toContain('dk_await_log "$k2" "$TOOK_OVER" "$ADOPT_S"');
        expect(SCRIPT).toContain('dk_await_log "$k2d" "$TOOK_OVER" "$ADOPT_S"');
        expect(SCRIPT).not.toMatch(/dk_await_log "\$\w+" "\$TOOK_OVER" 120/);
    });

    // Issue #829: a run reports its slow and unended attempts, and can watch for stalled containers while it runs.
    it('reports the slow attempts at the end and watches for stalled containers only on request', () => {
        const cleanup = SCRIPT.slice(SCRIPT.indexOf('\ncleanup() {'), SCRIPT.indexOf('\ntrap cleanup EXIT'));
        expect(cleanup).toContain(`node "$REPO/scripts/lane-slow-jobs.mjs" "$work/driver.log" "$\{LANE_SLOW_S:-30}"`);
        expect(cleanup).toContain('>"$work/slow-jobs.txt"');
        expect(cleanup).toContain('"$work"/slow-jobs.txt');
        expect(cleanup).toContain('[ -n "$stall_watch_pid" ] && kill "$stall_watch_pid"');
        expect(cleanup.indexOf('lane-slow-jobs.mjs')).toBeLessThan(cleanup.indexOf('rm -rf "$work"'));
        expect(SCRIPT).toContain('--watch-stalls) WATCH_STALLS=1 ;;');
        expect(SCRIPT).toContain(`WATCH_STALLS="$\{LANE_WATCH_STALLS:-0}"`);
        const watcher = SCRIPT.slice(SCRIPT.indexOf('\nwatch_stalls() {'), SCRIPT.indexOf('\ncleanup() {'));
        expect(watcher).toContain('LANE_STALL_S:-120');
        expect(watcher).toContain('timeout 10 docker ps -q --filter "label=factory.job=$job"');
        expect(watcher).toContain('cat "$work/created-jobs"');
        expect(watcher).toContain('"$work/stalls/$c.log"');
        expect(watcher).toContain('dump_container "$c"');
        expect(SCRIPT).toMatch(/\[ "\$WATCH_STALLS" = 1 \] && \{\n {4}watch_stalls &\n {4}stall_watch_pid=\$!\n\}/);
    });

    // Issue #822: an expired lease is the lost attempt's interruption, at max_attempts 1, and a
    // driver lost together with its runner is redone by a replacement in the lost session.
    it('the node-disruption phase recovers an expiry at the last attempt, and a runner lost with its driver', () => {
        const start = SCRIPT.indexOf("echo '# node disruption'");
        const phase = SCRIPT.slice(start, SCRIPT.indexOf("echo '# acceptance"));
        expect(SCRIPT).toContain("EXPIRED='the lease expired: its driver went silent'");
        // The cap is checked, not assumed (driver/test/lane-last-attempt.test.ts).
        expect(phase).toContain('capped="$(last_attempt "$killed")" && ok');
        expect(phase).toContain('capped="$(last_attempt "$lost")" && ok');
        expect(phase).toContain('docker ps -aq --filter "label=factory.job=$lost" |');
        expect(phase).toContain('"job $lost: attempt 1 resuming session $lost_session"');
        expect(phase).toContain('upstream:0');
    });

    it('the mcp phase signs a member in through the stub identity provider and settles a task through the MCP tools', () => {
        const start = SCRIPT.indexOf("echo '# mcp (board + driver + MCP client, stub runner)'");
        expect(start).toBeGreaterThan(SCRIPT.indexOf("echo '# question round trip"));
        const phase = SCRIPT.slice(start, SCRIPT.lastIndexOf("printf '\\n%d passed"));
        expect(phase).toContain('MCP_ENABLED=true');
        expect(phase).toContain('AUTH_MODE=github');
        expect(phase).toContain('node e2e/stub-idp.mjs');
        expect(phase).toContain('GITHUB_OAUTH_AUTHORIZE_URL=');
        expect(phase).toContain('scripts/mcp-phase-client.mjs');
        expect(phase).toContain('disruption_driver JOB_BOARD_URL="$MCP_BASE"');
        const client = readFileSync(join(ROOT, 'scripts/mcp-phase-client.mjs'), 'utf8');
        for (const tool of ['create_task', 'wait_task', 'get_task_result', 'read_job_log']) {
            expect(client).toContain(`'${tool}'`);
        }
        expect(client).toContain('/api/oauth/consent/approve');
    });

    it('the replay phase replays a finished task through the CLI and counts pushes, PRs and notification rows', () => {
        const start = SCRIPT.indexOf("echo '# replay (board + driver + CLI, stub runner)'");
        expect(start).toBeGreaterThan(SCRIPT.indexOf('begin_phase pinned-skills'));
        expect(start).toBeLessThan(SCRIPT.indexOf('begin_phase mcp'));
        const phase = SCRIPT.slice(start, SCRIPT.indexOf('begin_phase mcp'));
        for (const needle of [
            'node cli/dist/index.js',
            'replay create',
            '--executor "$ORG_EXECUTOR" --executor-scope org',
            '--wait',
            'lane-pushes.log',
            'git-receive-pack minted',
            'lane-gh-prs',
            'notification_event',
            "stream = 'replay-diff'",
            '/api/tasks',
            'lane_allowance_sql',
            'replay-cli-home',
            '>>"$work/created-jobs"',
        ]) {
            expect(phase, needle).toContain(needle);
        }
        expect(SCRIPT).toContain('npm run build -w cli');
        expect(readLaneScript('scripts/lanes/jobs/service-fixture.sh')).toContain('selected_phase replay');
    });

    // Issue #831: two drivers on two boards under one shared admission budget, one of them killed.
    it('the capacity phase runs two boards and two drivers under one shared budget, kills one, and samples the rows', () => {
        const start = SCRIPT.indexOf("echo '# capacity'");
        expect(start).toBeGreaterThan(SCRIPT.indexOf("echo '# run deadline'"));
        expect(start).toBeLessThan(SCRIPT.indexOf("echo '# review'"));
        const phase = SCRIPT.slice(start, SCRIPT.indexOf("echo '# review'"));
        expect(phase).toContain('ADMISSION_MAX_RUNNING=2');
        expect(phase).toContain('AUTH_MODE=github');
        expect(phase).toContain('DRIVER_WORKER=cap-a');
        expect(phase).toContain('DRIVER_WORKER=cap-b');
        expect(phase).toContain('kill -9');
        expect(phase).toContain('claimed_by');
        expect(phase).toContain('admission_slot_global');
        expect(phase).toContain('"$TOOK_OVER"');
        // The sampler reads under a timeout; an unreadable sample is counted apart, never zero.
        expect(phase).toContain('timeout 10');
        expect(phase).toContain('lane_extra_pids');
        // driver_kill() stays inside the driver-kill phase (its pin above); the dk_ helpers sit at file scope.
        expect(SCRIPT.indexOf('\ndk_log() {')).toBeLessThan(SCRIPT.indexOf("echo '# node disruption'"));
        expect(SCRIPT.indexOf('\ndk_clean() {')).toBeLessThan(SCRIPT.indexOf("echo '# node disruption'"));
        expect(SCRIPT.indexOf('\ndk_count() {')).toBeLessThan(SCRIPT.indexOf("echo '# node disruption'"));
        expect(SCRIPT.indexOf('\ndk_await_log() {')).toBeLessThan(SCRIPT.indexOf("echo '# node disruption'"));
    });

    // Issue #829: a driver killed at each step of a run, on real containers, finishes the task once.
    it('the driver-kill phase kills a real driver at setup, agent, gates and publish, then finishes once', () => {
        const start = SCRIPT.indexOf("echo '# driver kill'");
        expect(start).toBeGreaterThan(SCRIPT.indexOf("echo '# node disruption'"));
        expect(start).toBeLessThan(SCRIPT.indexOf("echo '# run deadline'"));
        const phase = SCRIPT.slice(start, SCRIPT.indexOf("echo '# run deadline'"));
        expect(phase).toContain('kill -9 "$driver_pid"');
        expect(phase).toContain('kill -TERM "$driver_pid"');
        expect(phase).toContain('DRIVER_REAP_INTERVAL_MS=2000');
        expect(phase).toContain('DRIVER_REAP_GRACE_MS=1000');
        expect(phase).toContain('DRIVER_HANDOVER_MS=2000');
        expect(SCRIPT).toContain("TOOK_OVER='took over the running agent of claim 1, whose driver was lost'");
        expect(phase).toContain('supervisor: rebound to claim 2');
        expect(phase).toContain("resumed gates from claim 1's checkpoint");
        // A group whose agent exited while its supervisor serves is taken over, never waited out.
        expect(phase).toContain('dk_log "$k4" "$TOOK_OVER"');
        expect(phase).toContain('dk_log "$k5" "$TOOK_OVER"');
        expect(phase).toContain('dk_log "$k4" "$ADOPTED" && bad \'k4: the finished runner was not waited out\'');
        expect(phase).toContain('dk_log "$k5" "$ADOPTED" && bad \'k5: the finished runner was not waited out\'');
        expect(phase).toContain('lane-pushes.log');
        expect(phase).toContain('lane-gh-prs');
        expect(phase).toContain('factory.claim-seq=2');
        expect(phase).toContain('label=factory.role=agent');
        // Barriers live on the job's own task volume, which the lane reads by name and never creates.
        expect(phase).toContain('lane_use "$k5"');
        expect(phase).toContain('lane_origin lane_count "$DK_ORIGIN/lane-pushes.log"');
        expect(phase).not.toContain('/workspaces');
        expect(SCRIPT).toContain("LANE_DIR='/task/.lane-kill'");
        expect(SCRIPT).toContain('[ "$(lane_vol_state)" = present ] || return 125');
        // An unconfirmed read is never "clean": the leftovers check fails on a docker error.
        expect(SCRIPT).toContain('lane_count() {');
        expect(SCRIPT).toContain('lane_left() {');
        // The shared recovery helpers sit at file scope, where node-disruption and this phase both see them.
        expect(SCRIPT.indexOf('\ndisruption_driver() {')).toBeLessThan(SCRIPT.indexOf("echo '# node disruption'"));
        expect(SCRIPT.indexOf('\nawait_released() {')).toBeLessThan(SCRIPT.indexOf("echo '# node disruption'"));
    });

    it('the orphan runner is removed one id at a time, not as one newline-joined argument', () => {
        // `docker rm -f "$(docker ps -aq …)"` hands every match to docker as ONE argument: with
        // more than one container left under the job label (the fence's runner plus anything the
        // reaper window missed), docker refuses the newline-joined list, the suppressed error
        // changes nothing, and the fleet stays on the daemon. The read loop removes each id on
        // its own and skips the empty match of a clean daemon.
        expect(SCRIPT).not.toContain('docker rm -f "$(docker ps -aq --filter "label=factory.job=$orphan")"');
        expect(SCRIPT).toContain('docker ps -aq --filter "label=factory.job=$orphan" |');
        expect(SCRIPT).toContain('while IFS= read -r container_id; do');
        expect(SCRIPT).toContain('[ -n "$container_id" ] && docker rm -f "$container_id" >/dev/null 2>&1');
    });

    // A lane run must leave the developer's checkout as it found it: the snapshot is taken before any
    // phase can write, and the check runs after the last one, on the raw script whose phase lines are anchors.
    it('snapshots the checkout before any phase and checks it after the last', () => {
        const raw = readFileSync(join(ROOT, 'scripts/test-jobs.sh'), 'utf8');
        const snapshot = raw.indexOf('lane_tree_snapshot "$REPO"');
        const check = raw.indexOf('lane_tree_check "');
        expect(snapshot).toBeGreaterThan(raw.indexOf('work="$(mktemp -d)"'));
        expect(snapshot).toBeLessThan(raw.indexOf('. "$REPO/scripts/lanes/jobs/board.sh"'));
        expect(check).toBeGreaterThan(raw.indexOf('. "$REPO/scripts/lanes/jobs/mcp.sh"'));
        expect(check).toBeLessThan(raw.lastIndexOf("printf '\\n%d passed"));
    });

    // The smoke repository is shared by every phase: a reviewer plan left committed would give later
    // phases' claims reviewerProfiles and reviewer containers they never asked for.
    it('clears the reviewer plan before the review phase stops its driver', () => {
        const phase = SCRIPT.slice(SCRIPT.indexOf('begin_phase review'), SCRIPT.indexOf('begin_phase acceptance'));
        expect(phase).toMatch(/verdict":"clean'\n\n[^\n]*\nwrite_bellows ''\nstop_driver\nfi/);
    });

    // The services phase ends on a file the parser refuses: `--phase services,pinned-skills` failed on it.
    it('clears the refused plan before the services phase stops its driver', () => {
        expect(readLaneScript('scripts/lanes/jobs/services.sh')).toMatch(/\nwrite_bellows ''\nstop_driver\n/);
    });

    // Every org a phase mints needs the lane's installation, or the gateway git route answers 409 for its checkout.
    it('gives every lane-created organization the installation through one helper', () => {
        expect(SCRIPT).toMatch(/\ngive_org_installation\(\) \{ # give_org_installation <org>/);
        for (const file of ['capacity', 'pinned-skills', 'agent-action', 'mcp']) {
            const text = readLaneScript(`scripts/lanes/jobs/${file}.sh`);
            expect(text, file).toContain('give_org_installation ');
        }
        expect(SCRIPT.match(/update organization set installation_id/g)).toHaveLength(1);
    });

    // The gateway and the board run on the host, which a macOS host cannot resolve host.docker.internal for.
    it('dials host-side URLs through LANE_HOST, keeping host.docker.internal for containers', () => {
        const storedModelUrl = /lane_(?:store_executors|connection_id|opencode_config)[^\n]*host\.docker\.internal/;
        for (const file of ['question-round-trip', 'pinned-skills', 'finish-gate', 'claude-gateway', 'agent-action']) {
            expect(readLaneScript(`scripts/lanes/jobs/${file}.sh`), file).not.toMatch(storedModelUrl);
        }
        expect(SCRIPT).not.toContain("LANE_IDLE_MODEL_URL='http://host.docker.internal");
        const gateway = readLaneScript('scripts/lanes/jobs/claude-gateway.sh');
        expect(gateway).not.toContain("require('dns').lookup");
        expect(gateway).toContain('http://$LANE_HOST:$cg_fake_port');
    });
});
