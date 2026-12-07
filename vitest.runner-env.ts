/**
 * Inside a Bellows runner the process environment carries the runner's own settings. Fixtures that
 * start child scripts with `{ ...process.env }` would hand them on: the executor entrypoint waits
 * on the runner's control channel and never exits, and `task-checkout.cjs` reads the runner's base
 * branch and answers `missing_base_branch`; the opencode entrypoint resumes the runner's session. A dev machine sets none of them, so every worker drops
 * them before a test file runs; a test that needs one sets it in its own child environment.
 */
const RUNNER_ENV = /^(FACTORY_|OPENCODE_|RUNNER_|BELLOWS_)|^(BASE_BRANCH|DEFAULT_BRANCH)$/;

for (const name of Object.keys(process.env)) {
    if (RUNNER_ENV.test(name)) delete process.env[name];
}
