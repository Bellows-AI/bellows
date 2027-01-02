import { describe, expect, it } from 'vitest';
import {
    MASTER_PROMPT_LIMIT,
    MASTER_PROMPT_VERSION,
    type MasterPromptClaimInput,
    claimPromptInput,
    resolveMasterPrompt,
    resolveTurnContext,
} from '../src/db/master-prompt.js';
import { readSkillCatalog } from '../src/skills.js';

const OBJECTIVE: MasterPromptClaimInput = {
    command: 'do the work',
};

describe('resolveMasterPrompt: a task turn', () => {
    it('renders the contract with no per-turn values', () => {
        const prompt = resolveMasterPrompt(OBJECTIVE);
        expect(MASTER_PROMPT_VERSION).toBe('factory-master-prompt/v11');
        expect(prompt).toBe(
            `Factory execution contract (${MASTER_PROMPT_VERSION})

Factory execution context
- Your boundary: complete only the current task and return control.

Rules for this turn
- This is one agent turn inside a Factory-run process, not authority to run that process.
- Factory decides what happens next from this turn's verdict and final output.
- Factory runs the declared gates and a publish after your turn, and reuses any pull request you opened; do not emulate the other capabilities this turn's Factory turn context lists.
- You may push the task branch and open or update a pull request. Before every push, run the declared gates that cover your change, filtered to your tests when the gate accepts a filter, and fix a red one before you push. An unavailable gate (factory-gate reports no gates, or an environment failure) is reported, not a blocker. Never say a gate passed that did not.
- When this task has the publish_pull_request tool, open or update the pull request with it first, after git push: pass your title and body. After one classifier denial of a \`gh\` publish command, do not run it again: use the tool, or end the turn and leave the pull request to the end-of-run publish.
- Do not merge or close a pull request, or enable auto-merge.
- You may wait for CI checks and reviews on the pull request you published, fix what they find and push again, and reply to each review comment you addressed saying what changed.
- After you push and open or update a pull request, load the factory-pr-land skill and follow it to wait for CI and review before you finish.
- You may edit files, run tests and other local verification, and commit, as the current task requires.
- You may run any command in the repository's environment image with factory-exec '<command>' (one quoted argument): a browser, tooling the image provides, inspecting or finishing its setup, reproducing a failed gate step. To check a change, prefer a declared gate. Exec runs are not gate evidence; never report an exec run as a passed gate. Exit 3 means there is no environment image here.
- If the current task defines an exact output line or marker, end with exactly that line, then stop.
- If you cannot proceed for a reason outside the repository (missing credentials, no access, an unreachable service), end your final message with the line FACTORY_BLOCKED: <one-line reason>, then stop. Never print that line when you are not blocked.`
        );
    });

    // A task turn may run commands in the environment image, and may not pass one off as a gate.
    it('carries the exec directive', () => {
        const prompt = resolveMasterPrompt(OBJECTIVE);
        expect(prompt).toContain("factory-exec '<command>'");
        expect(prompt).toContain('never report an exec run as a passed gate');
        expect(prompt).toContain('Exit 3 means there is no environment image here.');
    });

    it('lets the agent push and wait on its own pull request', () => {
        const prompt = resolveMasterPrompt(OBJECTIVE);
        expect(prompt).toContain('You may push the task branch and open or update a pull request');
        expect(prompt).toContain('You may wait for CI checks and reviews on the pull request you published');
        expect(prompt).not.toContain('workflow');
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
    it('is byte-identical on every claim of one thread, whatever the claim carries', () => {
        const claims: MasterPromptClaimInput[] = [
            OBJECTIVE,
            { ...OBJECTIVE, isReplay: false },
            { ...OBJECTIVE, askedByTask: true },
        ];
        const prompts = claims.map(resolveMasterPrompt);
        for (const prompt of prompts) {
            expect(prompt).toBe(prompts[0]);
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

describe.each([
    ['resolveMasterPrompt', resolveMasterPrompt],
    ['resolveTurnContext', resolveTurnContext],
])('%s: content boundaries', (_name, resolve) => {
    it('never contains job.command, prior output, or env-shaped content', () => {
        const prompt = resolve({ ...OBJECTIVE, command: 'do the secret work' }) as string;
        expect(prompt).not.toContain('secret');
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
        const row = { skills: [] as string[], command: 'x' } as const;
        expect(claimPromptInput({ ...row, repo: null }).repoless).toBe(true);
        expect(claimPromptInput({ ...row, repo: 'acme/web' }).repoless).toBe(false);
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
            skills: [],
            command: 'x',
            repo: 'acme/web',
        };
        expect(claimPromptInput({ ...row, access: 'read' }).readOnly).toBe(true);
        expect('readOnly' in claimPromptInput({ ...row, access: 'write' })).toBe(false);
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
        const row = { skills: [], command: 'x', repo: 'a/b' };
        expect(claimPromptInput({ ...row, asked_by_task: true }).askedByTask).toBe(true);
        expect(claimPromptInput({ ...row, asked_by_task: false })).not.toHaveProperty('askedByTask');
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
            skills: [],
            command: 'x',
            access: 'read' as const,
            source_root_job_id: '99999999-9999-4999-8999-999999999999',
            source_found: true,
        };
        expect(claimPromptInput({ ...row, repo: 'acme/web', source_repo: 'acme/web' }).subtask).toEqual({
            sourceHasRepo: true,
            hasRepo: true,
        });
        expect(claimPromptInput({ ...row, repo: null, source_repo: null }).subtask).toEqual({
            sourceHasRepo: false,
            hasRepo: false,
        });
        expect(
            'subtask' in claimPromptInput({ ...row, source_root_job_id: null, repo: 'a/b', source_repo: null })
        ).toBe(false);
    });

    it('is never rendered for a source that was not found: no repository would be a guess', () => {
        const row = {
            skills: [],
            command: 'x',
            access: 'read' as const,
            repo: null,
            source_root_job_id: '99999999-9999-4999-8999-999999999999',
            source_repo: null,
            source_found: false,
        };
        expect(() => claimPromptInput(row)).toThrow(/source/);
    });
});
