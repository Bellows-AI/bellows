import { OBJECTIVE_MODE, WORKFLOW_MODE } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import {
    MASTER_PROMPT_LIMIT,
    MASTER_PROMPT_VERSION,
    type MasterPromptClaimInput,
    claimPromptInput,
    resolveMasterPrompt,
    resolveTurnContext,
} from '../src/db/master-prompt.js';
import { COLLECT_HELPER_ID, REPLY_HELPER_ID } from '../src/db/workflows/workflow-blocks/github-review-reconcile.js';
import { PROBE_HELPER_ID } from '../src/db/workflows/workflow-blocks/merge-conflict-autofix.js';
import type { WorkflowDefinition } from '../src/db/workflows/workflow-schema.js';
import { readSkillCatalog } from '../src/skills.js';

const OBJECTIVE: MasterPromptClaimInput = {
    mode: OBJECTIVE_MODE,
    workflowNode: null,
    workflowName: null,
    snapshot: null,
    helperPlans: undefined,
    command: 'do the work',
};

const defaultSnapshot = (options: { review?: boolean; merge?: boolean } = {}): WorkflowDefinition => {
    const nodes: WorkflowDefinition['nodes'] = [
        { name: 'task', kind: 'agent', session: 'resume', publish: true, prompt: '{{command}}' },
    ];
    if (options.review) {
        nodes.push({
            name: 'review-reconciliation--collect',
            kind: 'agent',
            session: 'resume',
            gates: false,
            prompt: 'x',
            helperPlans: [{ helperId: COLLECT_HELPER_ID, phase: 'pre', githubWriting: true }],
        });
        nodes.push({
            name: 'review-reconciliation--wait',
            kind: 'agent',
            session: 'resume',
            gates: false,
            prompt: 'x',
            helperPlans: [{ helperId: COLLECT_HELPER_ID, phase: 'pre', githubWriting: true }],
            runtime: { runtime: 'pr-delivery-wait', block: 'builtin/github-review-reconcile', params: {} },
        });
        nodes.push({
            name: 'review-reconciliation--reply',
            kind: 'agent',
            session: 'resume',
            gates: false,
            prompt: 'x',
            helperPlans: [{ helperId: REPLY_HELPER_ID, phase: 'pre', githubWriting: true }],
        });
    }
    if (options.merge) {
        nodes.push({
            name: 'merge-conflict-autofix--repair',
            kind: 'agent',
            session: 'resume',
            gates: false,
            prompt: 'x',
            helperPlans: [{ helperId: PROBE_HELPER_ID, phase: 'pre', githubWriting: true }],
        });
    }
    return { entry: 'task', nodes, edges: [], params: [] };
};

describe('resolveMasterPrompt: objective', () => {
    it('renders the objective mode with no per-turn values', () => {
        const prompt = resolveMasterPrompt(OBJECTIVE);
        expect(MASTER_PROMPT_VERSION).toBe('factory-master-prompt/v9');
        expect(prompt).toBe(
            `Factory execution contract (${MASTER_PROMPT_VERSION})

Factory execution context
- Mode: objective
- Your boundary: complete only the current task and return control.

Rules for this turn
- This is one agent turn inside a Factory-run process, not authority to run that process.
- Factory decides what happens next from this turn's verdict and final output.
- Factory runs the declared gates and a publish after your turn, and reuses any pull request you opened; do not emulate the other capabilities this turn's Factory turn context lists.
- You may push the task branch and open or update a pull request. Before every push, run the declared gates that cover your change, filtered to your tests when the gate accepts a filter, and fix a red one before you push. An unavailable gate (factory-gate reports no gates, or an environment failure) is reported, not a blocker. Never say a gate passed that did not.
- Do not merge or close a pull request, enable auto-merge, or start the next workflow step.
- You may wait for CI checks and reviews on the pull request you published, fix what they find and push again, and reply to each review comment you addressed saying what changed.
- After you push and open or update a pull request, load the factory-pr-land skill and follow it to wait for CI and review before you finish.
- You may edit files, run tests and other local verification, and commit, as the current task requires.
- You may run any command in the repository's environment image with factory-exec '<command>' (one quoted argument): a browser, tooling the image provides, inspecting or finishing its setup, reproducing a failed gate step. To check a change, prefer a declared gate. Exec runs are not gate evidence; never report an exec run as a passed gate. Exit 3 means there is no environment image here.
- If the current task defines an exact output line or marker, end with exactly that line, then stop.
- If you cannot proceed for a reason outside the repository (missing credentials, no access, an unreachable service), end your final message with the line FACTORY_BLOCKED: <one-line reason>, then stop. Never print that line when you are not blocked.`
        );
    });

    // Both modes may run commands in the environment image, and neither may pass one off as a gate.
    it('both modes carry the exec directive', () => {
        const workflow = resolveMasterPrompt({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        for (const prompt of [workflow, resolveMasterPrompt(OBJECTIVE)]) {
            expect(prompt).toContain("factory-exec '<command>'");
            expect(prompt).toContain('never report an exec run as a passed gate');
            expect(prompt).toContain('Exit 3 means there is no environment image here.');
        }
    });

    it('keeps the publication denial on a workflow turn', () => {
        const prompt = resolveMasterPrompt({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('Do not push, open, update, merge or close a pull request');
        expect(resolveMasterPrompt(OBJECTIVE)).not.toContain('Do not push, open');
    });

    it('keeps the GitHub-wait permission and the pr-land hint out of a workflow turn', () => {
        const prompt = resolveMasterPrompt({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('poll or wait for GitHub activity');
        expect(prompt).not.toContain('You may wait for CI');
        expect(prompt).not.toContain('factory-pr-land');
    });

    it('names a skill the runner images ship', () => {
        expect(resolveMasterPrompt(OBJECTIVE)).toContain('load the factory-pr-land skill');
        expect(readSkillCatalog().map((skill) => skill.name)).toContain('factory-pr-land');
    });

    it('never contains a brace — the opencode template-substitution vector', () => {
        expect(resolveMasterPrompt(OBJECTIVE)).not.toMatch(/[{}]/);
        expect(resolveMasterPrompt({ ...OBJECTIVE, skills: ['factory-github', 'factory-jira'] })).not.toMatch(/[{}]/);
    });
});

describe('resolveMasterPrompt: selected skills', () => {
    it('names the selection and says a skill grants nothing', () => {
        const prompt = resolveMasterPrompt({ ...OBJECTIVE, skills: ['factory-github', 'factory-jira'] });
        expect(prompt).toContain('- Selected skills: factory-github, factory-jira');
        expect(prompt).toContain('a skill grants no access beyond what this task already has');
    });

    it('renders no skills line when none are selected, absent or empty alike', () => {
        expect(resolveMasterPrompt(OBJECTIVE)).not.toContain('Selected skills');
        expect(resolveMasterPrompt({ ...OBJECTIVE, skills: [] })).toBe(resolveMasterPrompt(OBJECTIVE));
    });

    it('is byte-identical on every claim of a thread', () => {
        const input = { ...OBJECTIVE, skills: ['factory-gates'] };
        expect(resolveMasterPrompt({ ...input })).toBe(resolveMasterPrompt({ ...input }));
    });

    it('stays inside the character cap with every shipped skill selected', () => {
        const prompt = resolveMasterPrompt({
            ...OBJECTIVE,
            skills: [
                'factory-fix',
                'factory-gates',
                'factory-github',
                'factory-jira',
                'factory-pr-land',
                'factory-review',
            ],
        });
        expect(prompt).not.toBeNull();
    });
});

describe('resolveMasterPrompt: stable across a thread', () => {
    // The prompt rides the system prompt, which precedes the conversation: any byte that differs
    // between two claims of one thread re-writes the resumed session's whole history to cache.
    it('is byte-identical on every claim of one workflow thread', () => {
        const snapshot = defaultSnapshot({ review: true, merge: true });
        const claims: MasterPromptClaimInput[] = [
            {
                command: 'do the work',
                workflowNode: 'task',
                mode: WORKFLOW_MODE,
                workflowName: 'default',
                snapshot,
                helperPlans: undefined,
            },
            {
                command: 'do the work',
                workflowNode: 'merge-conflict-autofix--repair',
                mode: WORKFLOW_MODE,
                workflowName: 'default',
                snapshot,
                helperPlans: [{ helperId: PROBE_HELPER_ID, phase: 'pre', githubWriting: true, input: null }],
            },
            {
                command: 'do the work',
                workflowNode: 'review-reconciliation--collect',
                mode: WORKFLOW_MODE,
                workflowName: 'default',
                snapshot,
                helperPlans: undefined,
            },
            {
                command: 'do the work',
                workflowNode: null,
                mode: WORKFLOW_MODE,
                workflowName: 'default',
                snapshot,
                helperPlans: undefined,
            },
        ];
        const prompts = claims.map(resolveMasterPrompt);
        for (const prompt of prompts) {
            expect(prompt).toBe(prompts[0]);
            expect(prompt).not.toContain('Current node');
            expect(prompt).not.toContain('Factory-managed capabilities');
            expect(prompt).not.toContain('run only the tests');
        }
    });
});

describe('resolveTurnContext: objective', () => {
    it('renders gates and publish always on, with the run-covering-gates rule', () => {
        expect(resolveTurnContext(OBJECTIVE)).toBe(
            `Factory turn context
- Factory-managed capabilities: declared gates, publish/reuse PR
- The declared gates also run when you finish and a red one sends you back to fix it, which is no reason to skip them earlier: run the declared gates that cover what you changed, filtered to your tests when the gate accepts a filter, and fix a red one before you finish.`
        );
    });
});

describe('resolveTurnContext: targeted-test rule', () => {
    it('tells a gated workflow node to run its covering gates itself, the ones at its finish sending it back on red', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('a red one sends you back to fix it, which is no reason to skip them earlier');
        expect(prompt).not.toContain('full test suite after your turn');
    });
});

describe('resolveTurnContext: default workflow', () => {
    it('names only the enabled optional blocks — both excluded', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('- Current node: task');
        expect(prompt).toContain('- Factory-managed capabilities: declared gates, publish/reuse PR');
        expect(prompt).not.toContain('review reconciliation');
        expect(prompt).not.toContain('merge-conflict repair');
    });

    it('names review reconciliation only when that block is selected', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot({ review: true }),
            helperPlans: undefined,
        });
        expect(prompt).toContain('review reconciliation');
        expect(prompt).not.toContain('merge-conflict repair');
    });

    it('names merge-conflict repair only when that block is selected', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot({ merge: true }),
            helperPlans: undefined,
        });
        expect(prompt).toContain('merge-conflict repair');
        expect(prompt).not.toContain('review reconciliation');
    });

    it('names both when both are selected, and names the durable wait the review block declares', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot({ review: true, merge: true }),
            helperPlans: undefined,
        });
        expect(prompt).toContain('review reconciliation');
        expect(prompt).toContain('merge-conflict repair');
        expect(prompt).toContain('durable GitHub waits');
    });
});

describe('resolveTurnContext: base workflow (fix-issue)', () => {
    it('omits declared gates on a node that opts out (fetch-issue, review both carry gates: false)', () => {
        const snapshot: WorkflowDefinition = {
            entry: 'review',
            nodes: [
                { name: 'review', kind: 'agent', session: 'fresh', gates: false, prompt: 'x' },
                { name: 'publish', kind: 'agent', session: 'resume', publish: true, prompt: 'x' },
            ],
            edges: [],
            params: [],
        };
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'review',
            mode: WORKFLOW_MODE,
            workflowName: 'fix-issue',
            snapshot,
            helperPlans: undefined,
        });
        expect(prompt).toBe(
            'Factory turn context\n- Current node: review\n- Factory-managed capabilities: publish/reuse PR'
        );
    });
});

describe('resolveTurnContext: pre/post helper phases', () => {
    it('names pre-turn helper steps for this claim only', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: [{ helperId: 'some-helper', phase: 'pre', githubWriting: false, input: null }],
        });
        expect(prompt).toContain('pre-turn helper steps');
        expect(prompt).not.toContain('post-turn helper steps');
    });

    it('names post-turn helper steps for this claim only', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: [{ helperId: 'some-helper', phase: 'post', githubWriting: false, input: null }],
        });
        expect(prompt).toContain('post-turn helper steps');
        expect(prompt).not.toContain('pre-turn helper steps');
    });

    it('names an unrecognized helper id generically as board helper steps', () => {
        const snapshot: WorkflowDefinition = {
            entry: 'task',
            nodes: [
                {
                    name: 'task',
                    kind: 'agent',
                    session: 'resume',
                    prompt: 'x',
                    helperPlans: [{ helperId: 'a-future-block-helper', phase: 'pre', githubWriting: false }],
                },
            ],
            edges: [],
            params: [],
        };
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'custom',
            snapshot,
            helperPlans: undefined,
        });
        expect(prompt).toContain('board helper steps');
    });
});

describe('resolveTurnContext: member follow-up', () => {
    it('names the turn as a member follow-up when off-graph inside a workflow thread', () => {
        const prompt = resolveTurnContext({
            command: 'do the work',
            workflowNode: null,
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('- Turn: member follow-up');
        expect(prompt).not.toContain('Current node');
    });
});

describe.each([
    ['resolveMasterPrompt', resolveMasterPrompt],
    ['resolveTurnContext', resolveTurnContext],
])('%s: fail-closed', (_name, resolve) => {
    it('refuses (null) when a node claim carries no snapshot at all', () => {
        expect(
            resolve({
                command: 'do the work',
                workflowNode: 'task',
                mode: WORKFLOW_MODE,
                workflowName: 'default',
                snapshot: null,
                helperPlans: undefined,
            })
        ).toBeNull();
    });

    it('refuses (null) when the claimed node is missing from its own snapshot', () => {
        expect(
            resolve({
                command: 'do the work',
                workflowNode: 'ghost-node',
                mode: WORKFLOW_MODE,
                workflowName: 'default',
                snapshot: defaultSnapshot(),
                helperPlans: undefined,
            })
        ).toBeNull();
    });
});

describe('resolveMasterPrompt: workflow name safety', () => {
    it('withholds a workflow name that could inject opencode template syntax', () => {
        const prompt = resolveMasterPrompt({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: '{env:GITHUB_TOKEN}',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('- Workflow: (custom workflow; name not shown)');
        expect(prompt).not.toMatch(/[{}]/);
    });

    it('withholds a 100-character junk name past the safe display shape', () => {
        const junk = `ok-but-then-${'*'.repeat(90)}`;
        const prompt = resolveMasterPrompt({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: junk,
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('- Workflow: (custom workflow; name not shown)');
    });

    it('names the mode and workflow on a workflow claim', () => {
        const prompt = resolveMasterPrompt({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('- Mode: workflow');
        expect(prompt).toContain('- Workflow: default');
    });

    it('renders an ordinary workflow name verbatim', () => {
        const prompt = resolveMasterPrompt({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'fix-issue (v2) #9',
            snapshot: defaultSnapshot(),
            helperPlans: undefined,
        });
        expect(prompt).toContain('- Workflow: fix-issue (v2) #9');
    });
});

describe.each([
    ['resolveMasterPrompt', resolveMasterPrompt],
    ['resolveTurnContext', resolveTurnContext],
])('%s: content boundaries', (_name, resolve) => {
    it('never contains job.command, prior output, or env-shaped content', () => {
        const prompt = resolve({
            command: 'do the work',
            workflowNode: 'task',
            mode: WORKFLOW_MODE,
            workflowName: 'default',
            snapshot: defaultSnapshot({ review: true, merge: true }),
            helperPlans: [{ helperId: 'x', phase: 'pre', githubWriting: false, input: { secret: 'nope' } }],
        }) as string;
        expect(prompt).not.toContain('secret');
        expect(prompt).not.toContain('nope');
        expect(prompt.length).toBeLessThanOrEqual(MASTER_PROMPT_LIMIT);
    });
});

describe('resolveMasterPrompt: a /name token in the task', () => {
    const LINE = 'A `/name` in the task names a skill: load it with your skill tool and follow it.';

    it('a /name token adds the load-skill line', () => {
        for (const command of ['/fix the login bug', 'please run /factory-pr-land now', 'a\n/review_2 it']) {
            expect(resolveMasterPrompt({ ...OBJECTIVE, command })).toContain(LINE);
        }
    });

    it('no token, no line', () => {
        expect(resolveMasterPrompt(OBJECTIVE)).not.toContain(LINE);
        expect(resolveMasterPrompt({ ...OBJECTIVE, command: 'fix it' })).not.toContain(LINE);
    });

    it("a URL path ('a/b') is not a token", () => {
        for (const command of ['see a/b', 'open https://example.com/fix', 'src/fix.ts and 1/2']) {
            expect(resolveMasterPrompt({ ...OBJECTIVE, command })).not.toContain(LINE);
        }
    });

    it('is runner-neutral and brace-free', () => {
        expect(resolveMasterPrompt({ ...OBJECTIVE, command: '/fix' })).not.toMatch(/[{}]/);
    });
});

describe('resolveMasterPrompt: repository-free', () => {
    it('tells a repository-free turn it has no repository, gates or publication', () => {
        const prompt = resolveMasterPrompt({ ...OBJECTIVE, repoless: true })!;
        expect(prompt).toContain(
            '- This task has no repository: you work in an empty scratch directory, no gates are declared, and Factory publishes nothing — no branch, commit or pull request leaves this run.'
        );
        expect(prompt).not.toContain('factory-exec');
        expect(prompt).not.toContain('push the task branch');
        expect(prompt).not.toContain('factory-pr-land');
    });
});

describe('resolveTurnContext: repository-free', () => {
    it('lists no capabilities on a repository-free turn', () => {
        expect(resolveTurnContext({ ...OBJECTIVE, repoless: true })).toBe(
            'Factory turn context\n- Factory-managed capabilities: (none declared for this run)'
        );
    });
});

describe('claimPromptInput: repository-free', () => {
    it('marks a claim repository-free exactly when its row has no repo', () => {
        const row = {
            mode: OBJECTIVE_MODE,
            workflow_node: null,
            workflow_name: null,
            skills: [] as string[],
            command: 'x',
        } as const;
        expect(claimPromptInput({ ...row, repo: null }, null, undefined).repoless).toBe(true);
        expect(claimPromptInput({ ...row, repo: 'acme/web' }, null, undefined).repoless).toBe(false);
    });
});

describe('a read-only run', () => {
    const READ_ONLY = { ...OBJECTIVE, readOnly: true };

    it('is told it can write nothing outside its checkout, and how to read GitHub', () => {
        const prompt = resolveMasterPrompt(READ_ONLY) ?? '';
        expect(prompt).toContain('This is a read-only run');
        expect(prompt).toContain('gh api repos/<owner>/<repo>/pulls/<number>');
        expect(prompt).toContain('GraphQL is refused');
        expect(prompt).toContain('FACTORY_BLOCKED');
        // Nothing of the ordinary turn's permissions, nor of the gates and image a read-only run does not have.
        for (const absent of ['You may push', 'factory-pr-land', 'factory-exec', 'declared gates']) {
            expect([absent, prompt.includes(absent)]).toEqual([absent, false]);
        }
        expect(resolveTurnContext(READ_ONLY)).toBe(
            'Factory turn context\n- Factory-managed capabilities: (none declared for this run)'
        );
    });

    it('keeps those rules on a replay of it', () => {
        expect(resolveMasterPrompt({ ...READ_ONLY, isReplay: true })).toBe(resolveMasterPrompt(READ_ONLY));
    });

    it('is what a claimed row with read access resolves to, and a row with write access does not', () => {
        const row = {
            mode: OBJECTIVE.mode,
            workflow_node: null,
            workflow_name: null,
            skills: [],
            command: 'x',
            repo: 'acme/web',
        };
        expect(claimPromptInput({ ...row, access: 'read' }, null, undefined).readOnly).toBe(true);
        expect('readOnly' in claimPromptInput({ ...row, access: 'write' }, null, undefined)).toBe(false);
    });
});

describe('resolveTurnContext: a request another task asked for', () => {
    const asked = { ...OBJECTIVE, askedByTask: true };

    it('says how to hand an answer over, without requiring one', () => {
        const text = resolveTurnContext(asked)!;
        expect(text).toContain('asked for by another task');
        expect(text).toContain('factory-artifact submit-result');
        expect(text).toContain('submit_result');
        expect(text).not.toMatch(/error|require|must/i);
        expect(text).not.toContain('verdict');
        expect(text.length).toBeLessThan(MASTER_PROMPT_LIMIT);
    });

    it('is absent for a request nobody asked for, and never touches the thread-invariant master prompt', () => {
        expect(resolveTurnContext(OBJECTIVE)).not.toContain('submit_result');
        expect(resolveMasterPrompt(asked)).toBe(resolveMasterPrompt(OBJECTIVE));
    });

    it('is left out of a replay, which is sealed and submits nothing', () => {
        expect(resolveTurnContext({ ...asked, isReplay: true })).not.toContain('submit_result');
    });

    it('is read from the claimed row by claimPromptInput', () => {
        const row = {
            mode: OBJECTIVE.mode,
            workflow_node: null,
            workflow_name: null,
            skills: [],
            command: 'x',
            repo: 'a/b',
        };
        expect(claimPromptInput({ ...row, asked_by_task: true }, null, undefined).askedByTask).toBe(true);
        expect(claimPromptInput({ ...row, asked_by_task: false }, null, undefined)).not.toHaveProperty('askedByTask');
    });
});

/** A subtask (204): a read-only run that reads the files of the task that started it, at /source. */
describe('a subtask', () => {
    const SUBTASK = { ...OBJECTIVE, readOnly: true };
    const ofRepositoryTask = { ...SUBTASK, subtask: { sourceHasRepo: true, hasRepo: true } };
    const ofCoordinator = { ...SUBTASK, repoless: true, subtask: { sourceHasRepo: false, hasRepo: false } };
    const ofCoordinatorOnRepo = { ...SUBTASK, subtask: { sourceHasRepo: false, hasRepo: true } };
    const textOf = (input: typeof SUBTASK) => resolveMasterPrompt(input) ?? '';

    it('of a repository task is told where its files are, and that its own clone is not them', () => {
        const prompt = textOf(ofRepositoryTask);
        expect(prompt).toContain('This is a subtask');
        expect(prompt).toContain('/source/<name>');
        expect(prompt).toContain('read-only');
        expect(prompt).toContain('may change while you read');
        expect(prompt).toContain('looks cut off');
        expect(prompt).toContain('copy');
        expect(prompt).toContain('/task is scratch');
        expect(prompt).toContain('earlier commit, not the work to check');
        expect(prompt).not.toContain('read-only checkout');
    });

    it('of a coordinator without a repository finds the files in /source, with no clone and no checkout', () => {
        const prompt = textOf(ofCoordinator);
        expect(prompt).toContain('in /source');
        expect(prompt).not.toContain('/source/<name>');
        expect(prompt).not.toContain('earlier commit');
        expect(prompt).not.toContain('read-only checkout');
    });

    it('of a coordinator that named a repository works in a read-only checkout', () => {
        const prompt = textOf(ofCoordinatorOnRepo);
        expect(prompt).toContain('working directory is a read-only checkout');
        expect(prompt).not.toContain('earlier commit');
        expect(prompt).not.toContain('/source/<name>');
    });

    it.each([
        ['of a repository task', ofRepositoryTask],
        ['of a coordinator', ofCoordinator],
        ['of a coordinator on a repository', ofCoordinatorOnRepo],
    ])(
        '%s says that nothing leaves it, that it starts nothing and that its final message is the result',
        (_, input) => {
            const prompt = textOf(input);
            expect(prompt).toContain('cannot start or steer tasks');
            expect(prompt).toContain('final message is the result');
            expect(prompt).toContain('FACTORY_BLOCKED');
            for (const absent of ['You may push', 'factory-pr-land', 'factory-exec', 'declared gates']) {
                expect([absent, prompt.includes(absent)]).toEqual([absent, false]);
            }
        }
    );

    it.each([
        ['of a repository task', ofRepositoryTask],
        ['of a coordinator', ofCoordinator],
        ['of a coordinator on a repository', ofCoordinatorOnRepo],
    ])('%s is told that read-only is about the files, not about its work', (_, input) => {
        const prompt = textOf(input);
        expect(prompt).toContain('Read-only is about those files, not about your work');
        expect(prompt).toContain('as a diff in your final message, instead of refusing');
    });

    it.each([
        ['of a repository task', ofRepositoryTask],
        ['of a coordinator', ofCoordinator],
        ['of a coordinator on a repository', ofCoordinatorOnRepo],
    ])('the text %s stays below the limit', (_, input) => {
        expect(textOf(input).length).toBeLessThanOrEqual(MASTER_PROMPT_LIMIT);
        expect((resolveTurnContext(input) ?? '').length).toBeLessThanOrEqual(MASTER_PROMPT_LIMIT);
    });

    it('is the same text for every claim of its thread', () => {
        expect(textOf({ ...ofRepositoryTask, command: 'a follow-up' })).toBe(textOf(ofRepositoryTask));
    });

    it('leaves a saved read-only agent’s text as it was', () => {
        const prompt = textOf(SUBTASK);
        expect(prompt).toContain('This is a read-only run');
        expect(prompt).not.toContain('/source');
        expect(prompt).not.toContain('subtask');
    });

    it('is what a claimed row with a source resolves to, from the source’s repository and its own', () => {
        const row = {
            mode: OBJECTIVE.mode,
            workflow_node: null,
            workflow_name: null,
            skills: [],
            command: 'x',
            access: 'read' as const,
            source_root_job_id: '99999999-9999-4999-8999-999999999999',
            source_found: true,
        };
        expect(
            claimPromptInput({ ...row, repo: 'acme/web', source_repo: 'acme/web' }, null, undefined).subtask
        ).toEqual({
            sourceHasRepo: true,
            hasRepo: true,
        });
        expect(claimPromptInput({ ...row, repo: null, source_repo: null }, null, undefined).subtask).toEqual({
            sourceHasRepo: false,
            hasRepo: false,
        });
        expect(
            'subtask' in
                claimPromptInput({ ...row, source_root_job_id: null, repo: 'a/b', source_repo: null }, null, undefined)
        ).toBe(false);
    });

    it('is never rendered for a source that was not found: no repository would be a guess', () => {
        const row = {
            mode: OBJECTIVE.mode,
            workflow_node: null,
            workflow_name: null,
            skills: [],
            command: 'x',
            access: 'read' as const,
            repo: null,
            source_root_job_id: '99999999-9999-4999-8999-999999999999',
            source_repo: null,
            source_found: false,
        };
        expect(() => claimPromptInput(row, null, undefined)).toThrow(/source/);
    });
});
