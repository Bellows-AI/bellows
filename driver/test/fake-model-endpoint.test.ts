import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_MAILBOX_DIR, GO_MARKER, MAILBOX_FILES, MAILBOXES } from '../src/supervisor-contract.js';
import { agentLaunchArgs, containerHardeningArgs } from '../src/docker/docker.js';
import { REPO_ROOT as ROOT, readLaneScript } from './fixtures/repo-files.js';
import { liveSupervisors, stopSupervisors, superviseTracked } from './fixtures/supervisor-tracker.js';

/*
 * The scripted model endpoint behind the `test:jobs` cooperative-Stop lane. The lane
 * itself needs docker and the real CLIs; what is pinned here is the endpoint's protocol, so a lane
 * failure is never the stub's fault, and the lane's wiring.
 */
const ENDPOINT = join(ROOT, 'scripts/fake-model-endpoint.mjs');
/** The step ids the supervisor accepts (`STEP_ID` of supervisor.cjs). */
const STEP_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
process.env.SUPERVISOR_NO_MAIN = '1';
const supervisor = createRequire(import.meta.url)('../src/scripts/supervisor.cjs') as {
    supervise: (env: Record<string, string>, log: (line: string) => void) => Promise<number>;
};

interface Endpoint {
    agentRequests: number;
    listen: (port?: number, host?: string) => Promise<number>;
    close: () => Promise<void>;
}
const open: Endpoint[] = [];
afterEach(async () => {
    for (const endpoint of open.splice(0)) await endpoint.close();
});
afterEach(stopSupervisors);
afterAll(() => expect(liveSupervisors()).toBe(0));

async function start(
    options: {
        firstDelayMs?: number;
        toolSteps?: number;
        ask?: boolean;
        askProse?: boolean;
        killTools?: boolean;
        probeFiles?: string[];
        steps?: { tool: string; input: object }[];
        allowOnly?: string[];
        finishGate?: boolean;
        openai?: boolean;
        holdFirstStreamMs?: number;
    } = {}
) {
    const { createFakeModelEndpoint } = (await import(pathToFileURL(ENDPOINT).href)) as {
        createFakeModelEndpoint: (options: object) => Endpoint;
    };
    const endpoint = createFakeModelEndpoint(options);
    open.push(endpoint);
    const port = await endpoint.listen(0, '127.0.0.1');
    return { endpoint, url: `http://127.0.0.1:${port}` };
}

const agentRequest = (url: string, stream: boolean) =>
    fetch(`${url}/v1/messages?beta=true`, {
        method: 'POST',
        body: JSON.stringify({ stream, tools: [{ name: 'Bash' }, { name: 'Read' }], messages: [] }),
    });

describe('the scripted model endpoint', () => {
    it('answers tool calls for the scripted steps, then ends the turn in text', async () => {
        const { endpoint, url } = await start({ toolSteps: 2 });

        const first = (await (await agentRequest(url, false)).json()) as {
            stop_reason: string;
            content: { name?: string; input?: { command: string } }[];
        };
        const second = (await (await agentRequest(url, false)).json()) as typeof first;
        const third = (await (await agentRequest(url, false)).json()) as typeof first;

        expect(first.stop_reason).toBe('tool_use');
        expect(first.content[0]).toMatchObject({ name: 'Bash', input: { command: 'touch step-1' } });
        expect(second.content[0]!.input?.command).toBe('touch step-2');
        expect(third.stop_reason).toBe('end_turn');
        expect(endpoint.agentRequests).toBe(3);
    });

    describe('a step names what an earlier tool answered', () => {
        const ID = '99999999-9999-4999-8999-999999999999';
        const ask = (url: string, messages: object[]) =>
            fetch(`${url}/v1/messages?beta=true`, {
                method: 'POST',
                body: JSON.stringify({
                    stream: false,
                    tools: [{ name: 'mcp__bellows__start_subtask' }, { name: 'mcp__bellows__wait_task' }],
                    messages,
                }),
            }).then(
                (answer) =>
                    answer.json() as Promise<{ stop_reason: string; content: { input?: unknown; text?: string }[] }>
            );
        const resultOf = (text: string) => [
            {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text }] }],
            },
        ];
        const steps = [
            { tool: 'mcp__bellows__start_subtask', input: { command: 'x' } },
            { tool: 'mcp__bellows__wait_task', input: { taskIds: ['{{uuid:1}}'], budgetSeconds: 5 } },
        ];

        it('puts the first uuid of the result of step N into a string of a later step', async () => {
            const { url } = await start({ steps });
            await ask(url, []);
            const second = await ask(url, resultOf(`queued ${ID} (queued){"id":"${ID}"}`));
            expect(second.content[0]!.input).toEqual({ taskIds: [ID], budgetSeconds: 5 });
        });

        const search = (...names: string[]) => ({ tool: 'ToolSearch', input: { query: `select:${names.join(',')}` } });
        const askWith = (url: string, tools: string[]) =>
            fetch(`${url}/v1/messages?beta=true`, {
                method: 'POST',
                body: JSON.stringify({ stream: false, tools: tools.map((name) => ({ name })), messages: [] }),
            }).then((answer) => answer.json() as Promise<{ content: { id?: string; name?: string; text?: string }[] }>);

        it('passes over a tool search the CLI does not need, and keeps the ids of the steps', async () => {
            const { url } = await start({ steps: [search('mcp__bellows__start_subtask'), steps[0]!] });
            const first = await askWith(url, ['Bash', 'mcp__bellows__start_subtask']);
            expect(first.content[0]).toMatchObject({ id: 'toolu_2', name: 'mcp__bellows__start_subtask' });
        });

        it('calls the tool search the CLI offers', async () => {
            const { url } = await start({ steps: [search('mcp__bellows__start_subtask'), steps[0]!] });
            const first = await askWith(url, ['Bash', 'ToolSearch']);
            expect(first.content[0]).toMatchObject({ id: 'toolu_1', name: 'ToolSearch' });
            const second = await askWith(url, ['Bash', 'ToolSearch', 'mcp__bellows__start_subtask']);
            expect(second.content[0]).toMatchObject({ id: 'toolu_2', name: 'mcp__bellows__start_subtask' });
        });

        it('does not pass over a search for a tool the CLI lists nowhere', async () => {
            const { url } = await start({ steps: [search('mcp__bellows__start_subtask'), steps[0]!] });
            const first = await askWith(url, ['Bash']);
            expect(first.content[0]!.text).toBe('missing tool ToolSearch');
        });

        it('ends the turn naming the step when that result had no uuid: nothing is called with an empty id', async () => {
            const { url } = await start({ steps });
            await ask(url, []);
            const second = await ask(url, resultOf('refused'));
            expect(second.stop_reason).toBe('end_turn');
            expect(second.content[0]!.text).toContain('no uuid in the result of step 1');
        });
    });

    it('answers the gateway-wired claude path, a leading /anthropic on the messages route', async () => {
        const { endpoint, url } = await start({ toolSteps: 1 });

        const answer = await fetch(`${url}/anthropic/v1/messages?beta=true`, {
            method: 'POST',
            body: JSON.stringify({ stream: false, tools: [{ name: 'Bash' }], messages: [] }),
        });

        expect(answer.status).toBe(200);
        expect(((await answer.json()) as { stop_reason: string }).stop_reason).toBe('tool_use');
        expect(endpoint.agentRequests).toBe(1);
    });

    it('reports the distinct credentials of the requests it received', async () => {
        const { url } = await start();
        const send = (headers: Record<string, string>) =>
            fetch(`${url}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ messages: [] }) });

        await send({ 'x-api-key': 'k1' });
        await send({ 'x-api-key': 'k1' });
        await send({ authorization: 'Bearer b1' });

        const seen = (await (await fetch(`${url}/requests`)).json()) as { authSeen: string[] };
        expect(seen.authSeen).toEqual(['k1', 'Bearer b1']);
    });

    it('holds only the first streamed answer after its first event', async () => {
        const { url } = await start({ holdFirstStreamMs: 300 });
        const held = async () =>
            ((await (await fetch(`${url}/requests`)).json()) as { streamsHeld: number }).streamsHeld;
        const startedAt = Date.now();

        const first = await agentRequest(url, true);
        const reader = first.body!.getReader();
        const head = await reader.read();
        expect(new TextDecoder().decode(head.value)).toContain('event: message_start');
        expect(await held()).toBe(1);
        let rest = '';
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            rest += new TextDecoder().decode(chunk.value);
        }
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(280);
        expect(rest).toContain('message_stop');

        const secondStartedAt = Date.now();
        await (await agentRequest(url, true)).text();
        expect(Date.now() - secondStartedAt).toBeLessThan(250);
        expect(await held()).toBe(1);
    });

    it('streams the same answer as server-sent events', async () => {
        const { url } = await start();

        const body = await (await agentRequest(url, true)).text();

        expect(body).toContain('event: message_start');
        expect(body).toContain('"type":"tool_use"');
        expect(body).toContain('"partial_json":"{\\"command\\":\\"touch step-1\\"');
        expect(body.trimEnd().endsWith('data: {"type":"message_stop"}')).toBe(true);
    });

    it('counts only requests that carry tools, and raises the stop inside the first step', async () => {
        const { endpoint, url } = await start({ firstDelayMs: 150 });
        const control = async () => ((await (await fetch(`${url}/control`)).json()) as { stop: boolean }).stop;

        expect(await control()).toBe(false);
        await fetch(`${url}/v1/messages`, { method: 'POST', body: JSON.stringify({ stream: false, messages: [] }) });
        expect(endpoint.agentRequests).toBe(0);
        expect(await control()).toBe(false);

        const pending = agentRequest(url, false);
        await new Promise((resolve) => setTimeout(resolve, 40));
        // The first agent request is still being held: the Stop is already up, mid-step.
        expect(await control()).toBe(true);
        expect(endpoint.agentRequests).toBe(0);
        await pending;
        expect(endpoint.agentRequests).toBe(1);
        await expect((await fetch(`${url}/requests`)).json()).resolves.toEqual({
            agentRequests: 1,
            authSeen: [],
            streamsHeld: 0,
            streamsCut: 0,
        });
    });
});

describe('the scripted model endpoint in kill-tools mode (issue #814)', () => {
    const KILLING_STEP =
        /^kill -TERM 1 2>\/dev\/null; kill -KILL -1 2>\/dev\/null; echo FACTORY_TOOL_OK; touch step-1$/;
    const toolResult = (id: string, text: string) => ({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: text }],
    });
    const killRequest = (url: string, messages: unknown[]) =>
        fetch(`${url}/v1/messages`, {
            method: 'POST',
            body: JSON.stringify({ stream: false, tools: [{ name: 'Bash' }], messages }),
        }).then((response) => response.json() as Promise<{ content: { input?: { command: string } }[] }>);

    it('has each scripted tool call kill everything its uid may signal, then report and mark the step', async () => {
        const { url } = await start({ killTools: true, toolSteps: 2 });
        const first = await killRequest(url, []);
        expect(first.content[0]!.input?.command).toMatch(KILLING_STEP);
    });

    it('counts each tool result that came back with the marker once, however often the history resends it', async () => {
        const { url } = await start({ killTools: true, toolSteps: 3 });
        const results = async () =>
            ((await (await fetch(`${url}/tool-results`)).json()) as { toolResults: number }).toolResults;
        await killRequest(url, []);
        await killRequest(url, [toolResult('toolu_1', 'FACTORY_TOOL_OK')]);
        await killRequest(url, [toolResult('toolu_1', 'FACTORY_TOOL_OK'), toolResult('toolu_2', 'Killed')]);
        await killRequest(url, [
            toolResult('toolu_1', 'FACTORY_TOOL_OK'),
            toolResult('toolu_2', 'Killed'),
            { role: 'assistant', content: [{ type: 'text', text: 'next' }] },
            toolResult('toolu_3', 'FACTORY_TOOL_OK'),
            { role: 'user', content: 'a reminder after the result' },
        ]);
        expect(await results()).toBe(2);
    });

    it('never raises a Stop: the run must end on its own', async () => {
        const { url } = await start({ killTools: true });
        await killRequest(url, []);
        expect(((await (await fetch(`${url}/control`)).json()) as { stop: boolean }).stop).toBe(false);
    });
});

describe('the scripted model endpoint in probe-files mode (issue #1006)', () => {
    it('scripts one Bash call whose command prints each path open, denied or other', async () => {
        const root = mkdtempSync(join(tmpdir(), 'probe-'));
        const sealed = join(root, 'sealed');
        mkdirSync(sealed);
        writeFileSync(join(sealed, 'f'), 'x');
        writeFileSync(join(root, 'readable'), 'x');
        chmodSync(sealed, 0);
        try {
            const { url } = await start({
                probeFiles: [join(root, 'readable'), join(sealed, 'f'), join(root, 'nope')],
            });
            const reply = (await (
                await fetch(`${url}/v1/messages`, {
                    method: 'POST',
                    body: JSON.stringify({ stream: false, tools: [{ name: 'Bash' }], messages: [] }),
                })
            ).json()) as { content: { input?: { command: string } }[] };
            const out = execFileSync('sh', ['-c', reply.content[0]!.input!.command], { cwd: root, encoding: 'utf8' });
            const marks = [1, 2, 3].map((n) => new RegExp(`^PROBE ${n} (.*)$`, 'm').exec(out)![1]!);
            expect(out).toContain('FACTORY_TOOL_OK');
            // root bypasses the mode bits, so the sealed directory only denies an unprivileged run.
            expect(marks[0]).toBe('open');
            if (process.getuid?.() !== 0) expect(marks[1]).toBe('denied');
            expect(marks[2]).toMatch(/^other: /);
        } finally {
            chmodSync(sealed, 0o700);
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('the scripted model endpoint in ask mode (issue #226)', () => {
    const askRequest = (url: string, messages: unknown[]) =>
        fetch(`${url}/v1/messages`, {
            method: 'POST',
            body: JSON.stringify({ stream: false, tools: [{ name: 'AskUserQuestion' }, { name: 'Bash' }], messages }),
        }).then((response) => response.json() as Promise<{ stop_reason: string; content: Record<string, any>[] }>);

    it('asks one Red-or-Blue question first, then reports the answer the tool_result carries', async () => {
        const { url } = await start({ ask: true });

        const first = await askRequest(url, []);
        expect(first.stop_reason).toBe('tool_use');
        expect(first.content[0]).toMatchObject({ type: 'tool_use', name: 'AskUserQuestion' });
        const [question] = first.content[0]!.input.questions;
        expect(question.options.map((option: { label: string }) => option.label)).toEqual(['Red', 'Blue']);

        const answered = await askRequest(url, [
            {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'User answered: "Blue"' }],
            },
        ]);
        expect(answered.content[0]!.text).toBe('ANSWER=Blue');

        const unanswered = await askRequest(url, [
            {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'denied', is_error: true }],
            },
        ]);
        expect(unanswered.content[0]!.text).toBe('ANSWER=missing');
    });

    const laterMessages = (result: Record<string, unknown>, trailing = 'Carry on.') => [
        { role: 'user', content: 'Ask me a question.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', ...result }] },
        { role: 'user', content: [{ type: 'text', text: `<system-reminder>${trailing}</system-reminder>` }] },
    ];

    it('reports ANSWER=Blue when a later message follows the tool_result that carries the answer', async () => {
        const { url } = await start({ ask: true });
        await askRequest(url, []);
        const answered = await askRequest(url, laterMessages({ content: 'User answered: "Blue"' }));
        expect(answered.content[0]!.text).toBe('ANSWER=Blue');
    });

    it('still reports ANSWER=missing when the toolu_ask result does not carry the answer, wherever it sits', async () => {
        const { url } = await start({ ask: true });
        await askRequest(url, []);
        const unanswered = await askRequest(
            url,
            laterMessages({ content: 'denied', is_error: true }, 'Blue is a colour.')
        );
        expect(unanswered.content[0]!.text).toBe('ANSWER=missing');
    });

    it('serves the tail of each ask-mode agent request on GET /asks', async () => {
        const { url } = await start({ ask: true });
        await askRequest(url, []);
        await askRequest(url, laterMessages({ content: 'User answered: "Blue"' }));
        const asks = (await (await fetch(`${url}/asks`)).json()) as {
            asks: {
                step: number;
                tail: { role: string; types: string[] }[];
                answerFound: boolean;
                result: string | null;
            }[];
        };
        expect(asks.asks).toHaveLength(2);
        expect(asks.asks[0]).toMatchObject({ step: 1, tail: [], answerFound: false, result: null });
        expect(asks.asks[1]).toMatchObject({
            step: 2,
            answerFound: true,
            result: 'User answered: "Blue"',
            tail: [
                { role: 'assistant', types: ['tool_use'] },
                { role: 'user', types: ['tool_result'] },
                { role: 'user', types: ['text'] },
            ],
        });
    });

    it('plays the board: pending on the first poll, then answered, with the POSTs counted', async () => {
        const { url } = await start({ ask: true });
        const poll = async () =>
            (await fetch(`${url}/question/toolu_ask`)).json() as Promise<{ state: string; answers?: object }>;
        const posts = async () =>
            ((await (await fetch(`${url}/questions`)).json()) as { questionPosts: number }).questionPosts;

        expect(await posts()).toBe(0);
        await fetch(`${url}/question`, { method: 'POST', body: '{}' });
        expect(await posts()).toBe(1);
        expect(await poll()).toEqual({ state: 'pending' });
        expect(await poll()).toEqual({
            state: 'answered',
            answers: { 'Which colour should the report use?': 'Blue' },
        });
    });

    // The executor entrypoint's stop poller reads /control too: a Stop raised here would make the
    // bridge deny the question as stopped, and the ask lane would never see its answer.
    it('never raises a Stop while it plays the question', async () => {
        for (const mode of [{ ask: true }, { askProse: true }]) {
            const { url } = await start(mode);
            await askRequest(url, []);
            expect(((await (await fetch(`${url}/control`)).json()) as { stop: boolean }).stop).toBe(false);
        }
    });
});

describe('the scripted model endpoint in ask-prose mode (issue #226)', () => {
    const request = (url: string, body: object) =>
        fetch(`${url}/v1/messages`, { method: 'POST', body: JSON.stringify({ stream: false, ...body }) }).then(
            (response) => response.json() as Promise<{ stop_reason: string; content: Record<string, any>[] }>
        );
    const agent = (url: string) =>
        request(url, { tools: [{ name: 'AskUserQuestion' }, { name: 'Bash' }], messages: [] });
    const hook = (url: string) =>
        request(url, {
            messages: [{ role: 'user', content: 'You decide whether an autonomous coding agent may stop.' }],
        });
    const hooks = async (url: string) =>
        ((await (await fetch(`${url}/hooks`)).json()) as { hookRequests: number }).hookRequests;

    it('ends the first turn on the prose question, then asks AskUserQuestion after the hook blocks', async () => {
        const { endpoint, url } = await start({ askProse: true });

        const first = await agent(url);
        expect(first.stop_reason).toBe('end_turn');
        expect(first.content[0]!.text).toBe('Which one should I use: Red or Blue?');

        const verdict = await hook(url);
        expect(JSON.parse(verdict.content[0]!.text)).toMatchObject({ ok: false });
        expect(await hooks(url)).toBe(1);

        // The CLI's continuation quotes the hook prompt back as "Stop hook feedback", tools attached:
        // an agent step, not a second evaluation.
        const second = await request(url, {
            tools: [{ name: 'AskUserQuestion' }, { name: 'Bash' }],
            messages: [
                {
                    role: 'user',
                    content: 'Stop hook feedback:\n[You decide whether an autonomous coding agent may stop.]',
                },
            ],
        });
        expect(second.content[0]).toMatchObject({ type: 'tool_use', name: 'AskUserQuestion' });
        expect(await hooks(url)).toBe(1);

        // The evaluation after the answer is stop_hook_active territory: allowed, not an agent request.
        expect(JSON.parse((await hook(url)).content[0]!.text)).toEqual({ ok: true });
        expect(endpoint.agentRequests).toBe(2);
    });
});

describe('the scripted model endpoint in finish-gate mode', () => {
    type Reply = {
        stop_reason: string;
        content: { type: string; id?: string; name?: string; text?: string; input?: { command?: string } }[];
    };
    const request = (url: string, body: object) =>
        fetch(`${url}/v1/messages`, { method: 'POST', body: JSON.stringify({ stream: false, ...body }) }).then(
            (response) => response.json() as Promise<Reply>
        );
    const tools = [{ name: 'Bash' }, { name: 'Read' }];
    const said = (reply: Reply) => ({ role: 'assistant', content: reply.content });
    const result = (id: string, content: unknown = '') => ({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content }],
    });
    const failure =
        'The "lane-finish" gate failed (round 1 of 3). Fix the cause so the gate passes, keeping the change as small as the fix allows, then finish again.\n\nGate output:\n';
    const report = async (url: string) =>
        (await (await fetch(`${url}/finish-gate`)).json()) as {
            agentRequests: number;
            fixCalls: number;
            failures: { gate: string; round: number; limit: number; sameSession: boolean }[];
            toolResults: { list: string | null; gate: string | null; exec: string | null };
        };
    const LIST = '{"tools":[{"id":"gate:lane-finish"},{"id":"gate:lane-adhoc"},{"id":"exec"}]}';
    const GATE = '{"verdict":"failed","exitCode":1,"output":"","artifacts":[]}';
    const EXEC = '{"exitCode":0,"output":"lane-exec-ok\\n","artifacts":[]}';
    /** Answers the three factory tool calls the mode opens with; returns the commands the model ran. */
    const callTools = async (url: string, history: object[]) => {
        const commands: string[] = [];
        // claude sends a string, opencode may send text blocks: both read back as the text.
        for (const content of [LIST, [{ type: 'text', text: GATE }], EXEC]) {
            const reply = await request(url, { tools, messages: history });
            expect(reply.content[0]).toMatchObject({ type: 'tool_use', name: 'Bash' });
            commands.push(reply.content[0]!.input?.command ?? '');
            history.push(said(reply), result(reply.content[0]!.id ?? '', content));
        }
        return commands;
    };

    it('in --finish-gate mode the model calls --list, the gate and exec once, then works', async () => {
        const { endpoint, url } = await start({ finishGate: true });
        const history: object[] = [{ role: 'user', content: 'do the task' }];

        expect(await callTools(url, history)).toEqual([
            'factory-gate --list',
            'factory-gate lane-adhoc',
            "factory-exec 'echo lane-exec-ok'",
        ]);
        // A resent history calls nothing twice: the next step is the work.
        const work = await request(url, { tools, messages: history });
        expect(work.content[0]!.input?.command).toBe('echo lane work > lane-finish-work.txt');
        expect(endpoint.agentRequests).toBe(4);
    });

    it('GET /finish-gate reports the three tool results', async () => {
        const { url } = await start({ finishGate: true });
        expect((await report(url)).toolResults).toEqual({ list: null, gate: null, exec: null });
        const history: object[] = [{ role: 'user', content: 'do the task' }];
        await callTools(url, history);
        await request(url, { tools, messages: history });
        expect((await report(url)).toolResults).toEqual({ list: LIST, gate: GATE, exec: EXEC });
    });

    it('makes a change that leaves the gate red, ends the turn, and fixes it only once the gate failure arrives', async () => {
        const { endpoint, url } = await start({ finishGate: true });
        const history: object[] = [{ role: 'user', content: 'do the task' }];
        await callTools(url, history);

        const work = await request(url, { tools, messages: history });
        expect(work.content[0]).toMatchObject({ type: 'tool_use', name: 'Bash' });
        expect(work.content[0]!.input?.command).not.toContain('.lane-finish');
        history.push(said(work), result(work.content[0]!.id ?? ''));
        const first = await request(url, { tools, messages: history });
        expect(first.stop_reason).toBe('end_turn');
        history.push(said(first));

        // The claude Stop hook's block reason, or the opencode relaunch prompt: the next user turn carries the message.
        history.push({ role: 'user', content: [{ type: 'text', text: `Stop hook feedback:\n${failure}` }] });
        const fix = await request(url, { tools, messages: history });
        expect(fix.content[0]).toMatchObject({ type: 'tool_use', input: { command: 'touch .lane-finish' } });
        history.push(said(fix), result(fix.content[0]!.id ?? ''));
        const last = await request(url, { tools, messages: history });
        expect(last.stop_reason).toBe('end_turn');

        expect(endpoint.agentRequests).toBe(7);
        expect(await report(url)).toEqual({
            agentRequests: 7,
            fixCalls: 1,
            failures: [{ gate: 'lane-finish', round: 1, limit: 3, sameSession: true }],
            toolResults: { list: LIST, gate: GATE, exec: EXEC },
        });
    });

    it('reads a failure in a fresh history as another session, and allows the Stop-hook evaluation', async () => {
        const { url } = await start({ finishGate: true });

        // opencode run sends its prompt argument as a JSON-quoted string inside the text block.
        await request(url, {
            tools,
            messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(failure) }] }],
        });
        expect((await report(url)).failures).toEqual([{ gate: 'lane-finish', round: 1, limit: 3, sameSession: false }]);

        const hook = await request(url, {
            messages: [{ role: 'user', content: 'You decide whether an autonomous coding agent may stop.' }],
        });
        expect(JSON.parse(hook.content[0]!.text ?? '')).toEqual({ ok: true });
        expect((await report(url)).agentRequests).toBe(1);
        expect(((await (await fetch(`${url}/control`)).json()) as { stop: boolean }).stop).toBe(false);
    });
});

describe('the scripted model endpoint as the step channel (issue #812)', () => {
    const poll = async (url: string, wait = 0) =>
        (await (await fetch(`${url}/step?wait=${wait}`)).json()) as {
            step?: { id: string; kind: string; argv: unknown[] };
        };
    const post = (url: string, path: string, body: object) =>
        fetch(`${url}${path}`, { method: 'POST', body: JSON.stringify(body) });

    it('releases the agent on the first poll, then finishes once the supervisor reports', async () => {
        const { url } = await start();

        const go = await poll(url);
        expect(go.step).toMatchObject({ kind: 'go', argv: [] });
        expect(go.step!.id).toMatch(STEP_ID);
        expect(await poll(url)).toEqual({});

        const acked = await post(url, `/step/${go.step!.id}`, { exitCode: 0, stdout: '', stderr: '', timedOut: false });
        expect(acked.status).toBe(200);
        expect(await acked.json()).toEqual({ ok: true });

        // A poll held open when the report lands is answered with the finish at once.
        const held = poll(url, 10_000);
        const reported = await post(url, '/report', { agentEnd: 'exit', drained: true });
        expect(await reported.json()).toEqual({ ok: true });
        const finish = await held;
        expect(finish.step).toMatchObject({ kind: 'finish', argv: [] });
        expect(finish.step!.id).toMatch(STEP_ID);
        expect(await poll(url)).toEqual({});
    });

    it('drops a held poll whose client went away, so the finish reaches the live poll', async () => {
        const { url } = await start();
        await poll(url);

        const cancel = new AbortController();
        const gone = fetch(`${url}/step?wait=10000`, { signal: cancel.signal }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 50));
        cancel.abort();
        await gone;
        await new Promise((resolve) => setTimeout(resolve, 50));

        const live = poll(url, 10_000);
        await new Promise((resolve) => setTimeout(resolve, 50));
        await post(url, '/report', { agentEnd: 'exit', drained: true });
        expect((await live).step).toMatchObject({ kind: 'finish' });
    });

    it('drives the real supervisor from go to its exit', async () => {
        const { url } = await start();
        const root = mkdtempSync(join(tmpdir(), 'lane-group-'));
        const box = (name: keyof typeof MAILBOXES) => join(root, MAILBOXES[name].path.split('/').pop()!);
        try {
            const done = superviseTracked(
                supervisor,
                {
                    FACTORY_CTL_ROOT: root,
                    SUPERVISOR_CONTROL_URL: url,
                    SUPERVISOR_CONTROL_TOKEN: 'lane',
                    SUPERVISOR_TICK_MS: '10',
                    SUPERVISOR_CONTROL_MS: '10',
                    SUPERVISOR_STEP_WAIT_MS: '200',
                    // The endpoint answers every call, so only a failed run ever reaches this: it
                    // keeps a stray supervisor from outliving the test by the default 90s.
                    SUPERVISOR_ORPHAN_MS: '2000',
                },
                () => {}
            );
            await vi.waitFor(
                () => expect(existsSync(join(box('in'), AGENT_MAILBOX_DIR, MAILBOX_FILES.go))).toBe(true),
                {
                    timeout: 5000,
                }
            );
            writeFileSync(join(box('out'), AGENT_MAILBOX_DIR, MAILBOX_FILES.agentExit), '0\n');

            await expect(done).resolves.toBe(0);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('the test-jobs ask lane', () => {
    const script = readLaneScript('scripts/test-jobs.sh');

    it('runs the real claude image against the endpoint in ask mode', () => {
        expect(script).toContain('ask_lane');
        expect(script).toContain('ask_lane tool --ask');
        expect(script).toContain('fake-model-endpoint.mjs "$flag"');
        expect(script).toContain('ANSWER=Blue');
    });

    it('runs the prose mode through the Stop hook', () => {
        expect(script).toContain('ask_lane prose --ask-prose');
        expect(script).toContain('the Stop hook turned the prose question into AskUserQuestion');
    });
});

describe('the test-jobs cooperative-Stop lane', () => {
    const script = readLaneScript('scripts/test-jobs.sh');

    it('drives both real executor images against the scripted endpoint', () => {
        expect(script).toContain('scripts/fake-model-endpoint.mjs');
        expect(script).toContain('stop_lane claude');
        expect(script).toContain('stop_lane opencode');
        expect(script).toContain('makes no model request after the stop');
    });

    // The real entrypoints wait on the go marker the endpoint's `go` order makes the supervisor write.
    it('gives the agent the go marker its entrypoint waits on', () => {
        expect(script).toContain(`-e FACTORY_CTL_GO=${GO_MARKER}`);
    });
});

describe('the tool-isolation lanes (issue #814)', () => {
    const script = readLaneScript('scripts/test-jobs.sh');
    const checks = readFileSync(join(ROOT, 'docker/tool-isolation-checks.sh'), 'utf8');
    /** The flag pairs the driver starts the agent container with (dockerArgs). */
    const driverPairs = (() => {
        const argv = [...containerHardeningArgs(), ...agentLaunchArgs()];
        return argv.flatMap((arg, i) => (i % 2 === 0 ? [`${arg} ${argv[i + 1]}`] : []));
    })();
    const lanePairs = (source: string) => {
        const line = source.split('\n').find((l) => l.startsWith('AGENT_FLAGS=('))!;
        const argv = line.slice('AGENT_FLAGS=('.length, -1).split(' ');
        return argv.flatMap((arg, i) => (i % 2 === 0 ? [`${arg} ${argv[i + 1]}`] : [])).sort();
    };

    it('runs both real CLIs isolated and as the honest control, in kill-tools mode', () => {
        for (const run of ['claude control', 'claude isolated', 'opencode control', 'opencode isolated']) {
            expect(script).toContain(`kill_lane ${run}`);
        }
        expect(script).toContain('fake-model-endpoint.mjs --kill-tools --tool-steps 2');
    });

    it('probes every docker/skills helper as the tool uid, against a private-directory control', () => {
        expect(script).toContain('lane_pair claude_skill_lanes opencode_skill_lanes');
        expect(script).toContain('fake-model-endpoint.mjs --probe-files');
        expect(script).toContain('FACTORY_TRANSCRIPT_DIR=/workspace/.factory/t');
        expect(script).toContain('XDG_DATA_HOME=/workspace/.factory/opencode/probe');
    });

    it('starts the agent with exactly the driver’s own agent flags, in the lane and in the image checks', () => {
        expect(lanePairs(script)).toEqual([...driverPairs].sort());
        expect(lanePairs(checks)).toEqual([...driverPairs].sort());
    });

    /** kill_lane's verdict for the control, run in bash with `ok`/`bad` stubbed to name which fired. */
    const controlVerdict = (status: number, counts: string, markers: string[]) => {
        const start = script.indexOf('kill_lane() {');
        const lane = script.slice(start, script.indexOf('\n}', start) + '\n}'.length);
        const verdict = lane.slice(lane.indexOf('    if [ "$mode" = isolated ]; then\n'), lane.lastIndexOf('\n}'));
        const dir = mkdtempSync(join(tmpdir(), 'kill-lane-'));
        try {
            for (const marker of markers) writeFileSync(join(dir, marker), '');
            return execFileSync('bash', ['-c', `ok() { echo ok; }\nbad() { echo bad; }\n${verdict}`], {
                env: { ...process.env, mode: 'control', cli: 'claude', status: String(status), counts, dir },
                encoding: 'utf8',
            }).trim();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    };

    // A CLI that fails before its first model request kills nothing, one that reports the first
    // tool's result outlived it, and one the lane's own timeout ended (124) hung rather than died.
    // The first tool's own marker is not required: dying with PID 1 can end its shell before
    // `touch step-1`.
    it('passes the control only on a signal death after one agent request and no tool result', () => {
        expect(controlVerdict(1, '0 0', [])).toBe('bad');
        expect(controlVerdict(137, '2 1', ['step-1'])).toBe('bad');
        expect(controlVerdict(124, '1 0', [])).toBe('bad');
        expect(controlVerdict(1, '1 0', [])).toBe('bad');
        expect(controlVerdict(137, '1 0', [])).toBe('ok');
        expect(controlVerdict(143, '1 0', ['step-1'])).toBe('ok');
    });
});

describe('the scripted model endpoint in OpenAI-wire mode ', () => {
    const chat = (url: string, body: object) =>
        fetch(`${url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ stream: false, ...body }) }).then(
            (response) =>
                response.json() as Promise<{
                    choices: {
                        message: {
                            content: string | null;
                            tool_calls?: { id: string; function: { name: string; arguments: string } }[];
                        };
                        finish_reason: string;
                    }[];
                }>
        );

    it('answers chat completions with the same scripted steps, tools as OpenAI function calls', async () => {
        const { endpoint, url } = await start({ openai: true, toolSteps: 2 });

        const first = await chat(url, { tools: [{ type: 'function', function: { name: 'Bash' } }] });
        expect(first.choices[0]!.finish_reason).toBe('tool_calls');
        expect(first.choices[0]!.message.tool_calls![0]!.function).toMatchObject({
            name: 'Bash',
            arguments: JSON.stringify({ command: 'touch step-1', description: 'touch a marker' }),
        });

        const second = await chat(url, { tools: [{ type: 'function', function: { name: 'Bash' } }] });
        expect(second.choices[0]!.message.tool_calls![0]!.function.arguments).toContain('step-2');
        const third = await chat(url, { tools: [{ type: 'function', function: { name: 'Bash' } }] });
        expect(third.choices[0]!.finish_reason).toBe('stop');
        expect(third.choices[0]!.message.content).toBe('done');
        expect(endpoint.agentRequests).toBe(3);
    });

    it('maps a tool-role message to the tool_result the scripted steps read', async () => {
        const { url } = await start({ openai: true, toolSteps: 2 });
        const toolMessages = (id: string, text: string) => ({
            tools: [{ type: 'function', function: { name: 'Bash' } }],
            messages: [
                {
                    role: 'assistant',
                    tool_calls: [{ id, type: 'function', function: { name: 'Bash', arguments: '{}' } }],
                },
                { role: 'tool', tool_call_id: id, content: text },
            ],
        });

        const first = await chat(url, { tools: [{ type: 'function', function: { name: 'Bash' } }] });
        const id = first.choices[0]!.message.tool_calls![0]!.id;
        const second = await chat(url, toolMessages(id, 'ok'));
        expect(second.choices[0]!.finish_reason).toBe('tool_calls');
        expect(second.choices[0]!.message.tool_calls![0]!.function.arguments).toContain('step-2');
    });

    it('streams the same answer as OpenAI server-sent events, ending with [DONE]', async () => {
        const { url } = await start({ openai: true, toolSteps: 1 });

        const body = await (
            await fetch(`${url}/v1/chat/completions`, {
                method: 'POST',
                body: JSON.stringify({
                    stream: true,
                    tools: [{ type: 'function', function: { name: 'Bash' } }],
                    messages: [],
                }),
            })
        ).text();

        expect(body).toContain('"object":"chat.completion.chunk"');
        expect(body).toContain('"tool_calls"');
        expect(body.trimEnd().endsWith('data: [DONE]')).toBe(true);
    });

    it('lists the declared model on /v1/models', async () => {
        const { url } = await start({ openai: true });
        const models = (await (await fetch(`${url}/v1/models`)).json()) as { data: { id: string }[] };
        expect(models.data.map((model) => model.id)).toEqual(['fake-model']);
    });

    it('the Anthropic wire is untouched beside it', async () => {
        const { url } = await start({});
        const reply = (await (
            await fetch(`${url}/v1/messages`, {
                method: 'POST',
                body: JSON.stringify({ stream: false, tools: [{ name: 'Bash' }], messages: [] }),
            })
        ).json()) as { content: { type: string }[] };
        expect(reply.content[0]!.type).toBe('tool_use');
    });
});

describe('the scripted model endpoint as the recorder of a read-only run', () => {
    const post = (url: string, body: object) => fetch(url, { method: 'POST', body: JSON.stringify(body) });
    const operations = async (url: string) =>
        ((await (await fetch(`${url}/operations`)).json()) as { operations: object[] }).operations;

    it('serves each wire under the gateway path the runner calls', async () => {
        const { url } = await start({ openai: true, toolSteps: 0 });
        for (const path of [
            '/anthropic/v1/messages',
            '/openai/anthropic/messages',
            '/openai/custom/chat/completions',
            '/openai/openai/responses',
        ]) {
            const answer = await post(`${url}${path}`, { model: 'm', messages: [], input: [] });
            expect([path, answer.status]).toEqual([path, 200]);
        }
    });

    it('records each model request with its method, raw path, query, model and whether it carried tools', async () => {
        const { url } = await start({ toolSteps: 0 });
        await fetch(`${url}/anthropic/v1/models`);
        await post(`${url}/anthropic/v1/messages?beta=true`, { model: 'probe-model', tools: [{ name: 'Bash' }] });
        await fetch(`${url}/requests`);

        expect(await operations(url)).toEqual([
            { method: 'GET', path: '/anthropic/v1/models', query: '', model: null, tools: false, status: 404 },
            {
                method: 'POST',
                path: '/anthropic/v1/messages',
                query: '?beta=true',
                model: 'probe-model',
                tools: true,
                status: 200,
            },
        ]);
    });

    it('refuses every model operation outside the given list, and records the refusal', async () => {
        const { endpoint, url } = await start({
            openai: true,
            toolSteps: 0,
            allowOnly: ['POST /openai/custom/chat/completions'],
        });
        expect((await post(`${url}/openai/custom/chat/completions`, { model: 'm' })).status).toBe(200);
        expect((await post(`${url}/openai/custom/chat/completions/`, { model: 'm' })).status).toBe(403);
        expect((await fetch(`${url}/openai/custom/chat/completions`)).status).toBe(403);
        expect((await post(`${url}/openai/custom/files`, {})).status).toBe(403);
        expect((await fetch(`${url}/v1/models`)).status).toBe(403);
        expect((await fetch(`${url}/requests`)).status).toBe(200);
        expect((await operations(url)).map((entry) => (entry as { status: number }).status)).toEqual([
            200, 403, 403, 403, 403,
        ]);
        expect(endpoint.agentRequests).toBe(0);
    });

    it('answers the Responses API with the same scripted steps, as function calls', async () => {
        const { endpoint, url } = await start({ openai: true, toolSteps: 1 });
        const request = { model: 'm', tools: [{ type: 'function', name: 'bash' }], input: [] };
        type Item = { type: string; name?: string; arguments?: string; content?: { text: string }[] };
        const first = (await (await post(`${url}/v1/responses`, request)).json()) as { output: Item[] };
        expect(first.output[0]).toMatchObject({
            type: 'function_call',
            name: 'bash',
            arguments: JSON.stringify({ command: 'touch step-1', description: 'touch a marker' }),
        });
        const second = (await (await post(`${url}/v1/responses`, request)).json()) as { output: Item[] };
        expect(second.output[0]).toMatchObject({ type: 'message', content: [{ text: 'done' }] });
        expect(endpoint.agentRequests).toBe(2);
    });

    it('maps a function_call_output item to the tool_result the scripted steps read', async () => {
        const { url } = await start({ openai: true, steps: [{ tool: 'bash', input: { command: 'pwd' } }] });
        const tools = [{ type: 'function', name: 'bash' }];
        await post(`${url}/v1/responses`, { tools, input: [] });
        await post(`${url}/v1/responses`, {
            tools,
            input: [{ type: 'function_call_output', call_id: 'toolu_1', output: 'the output' }],
        });
        const steps = JSON.stringify(await (await fetch(`${url}/steps`)).json());
        expect(steps).toContain('the output');
    });

    it('reports whether the model was told that a refused write is about one folder, in or beside the result', async () => {
        const { url } = await start({ openai: true, steps: [{ tool: 'bash', input: { command: 'pwd' } }] });
        const tools = [{ type: 'function', name: 'bash' }];
        const told = async () =>
            ((await (await fetch(`${url}/steps`)).json()) as { toldFolderOnly: boolean }).toldFolderOnly;
        const answer = (output: string) =>
            post(`${url}/v1/responses`, {
                tools,
                input: [{ type: 'function_call_output', call_id: 'toolu_1', output }],
            });
        await answer('EROFS');
        expect(await told()).toBe(false);
        await answer('This is about /source only, not about your whole run');
        expect(await told()).toBe(true);
    });

    it('streams a Responses answer from response.created to response.completed', async () => {
        const { url } = await start({ openai: true, toolSteps: 1 });
        const request = { model: 'm', stream: true, tools: [{ type: 'function', name: 'bash' }], input: [] };
        const eventsOf = async () =>
            [...(await (await post(`${url}/v1/responses`, request)).text()).matchAll(/^event: (.+)$/gm)].map(
                (match) => match[1]
            );
        expect(await eventsOf()).toEqual([
            'response.created',
            'response.output_item.added',
            'response.function_call_arguments.delta',
            'response.function_call_arguments.done',
            'response.output_item.done',
            'response.completed',
        ]);
        expect(await eventsOf()).toEqual([
            'response.created',
            'response.output_item.added',
            'response.content_part.added',
            'response.output_text.delta',
            'response.output_text.done',
            'response.content_part.done',
            'response.output_item.done',
            'response.completed',
        ]);
    });
});
