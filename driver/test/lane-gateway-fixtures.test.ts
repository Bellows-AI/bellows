import { describe, expect, it } from 'vitest';
import { readLaneScript } from './fixtures/repo-files.js';

/*
 * Wiring pins for the test:jobs lane fixtures that stand in for the gateway. The lanes need docker and the real
 * images; what is pinned here is the text that keeps each phase runnable alone and in the full phase order.
 */
describe('the claude credential canary', () => {
    const canary = readLaneScript('scripts/lanes/jobs/credential-canary.sh');
    const lane = readLaneScript('scripts/test-jobs.sh');

    it('starts its supervisor with a gateway pair, so the entrypoint finds a gateway', () => {
        expect(lane).toContain('SUPERVISOR_GATEWAY_URL=$4');
        expect(lane).toContain('SUPERVISOR_GATEWAY_TOKEN=lane-gateway-token');
        expect(canary).toMatch(/lane_group_up "\$name" "\$image" "\$host" (\$gateway|"\$gateway)/);
    });

    it('gives that supervisor an agent token and waits for the agent relay socket before the agent starts', () => {
        const up = lane.slice(lane.indexOf('lane_group_up() {'), lane.indexOf('lane_opencode_config() {'));
        expect(up).toContain('SUPERVISOR_AGENT_TOKEN=lane-agent-token');
        expect(up).toContain('test -S /factory/out/agent/control.sock');
    });

    it('still runs with a job id, the gateway-wired settings it probes', () => {
        expect(canary).toContain('RUNNER_JOB_ID=');
    });
});

describe('the Jira and Linear gateway cases', () => {
    const phase = readLaneScript('scripts/lanes/jobs/question-round-trip.sh');
    const gateway = phase.slice(phase.indexOf('connection_gateway_lane() {'));

    it("retire the provider's earlier lane connections before the task is created", () => {
        const retire = gateway.indexOf("set status = 'disconnected'");
        expect(retire).toBeGreaterThan(-1);
        expect(retire).toBeLessThan(gateway.indexOf('create_job'));
    });
});

describe('the claude gateway phase', () => {
    const phase = readLaneScript('scripts/lanes/jobs/claude-gateway.sh');

    it('brings the open board back before it creates a task, whatever phase ran before it', () => {
        const restore = phase.indexOf('open_board_ensure');
        expect(restore).toBeGreaterThan(-1);
        expect(restore).toBeLessThan(phase.indexOf('create_job'));
    });
});
