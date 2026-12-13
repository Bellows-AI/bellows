import { describe, expect, it } from 'vitest';
import {
    githubThreadOf,
    INVOCATION_STATUSES,
    invocationStatusOf,
    parseReplyMarker,
    parseReplyTarget,
    renderAgentReply,
    replyMarker,
    SETTLED_INVOCATION_STATUSES,
    type AgentReplyView,
    type InvocationThreadFacts,
} from '../src/agent-reply.js';

const ID = '11111111-1111-4111-8111-111111111111';

describe('parseReplyTarget', () => {
    it('parses a github_pr and a github_issue reply target', () => {
        expect(parseReplyTarget({ github_pr: 'acme/api#7' })).toEqual({
            ok: true,
            kind: 'github_pr',
            ref: 'acme/api#7',
            target: { github_pr: 'acme/api#7' },
        });
        expect(parseReplyTarget({ github_issue: 'acme/web#45' })).toEqual({
            ok: true,
            kind: 'github_issue',
            ref: 'acme/web#45',
            target: { github_issue: 'acme/web#45' },
        });
        expect(githubThreadOf('acme/api#7')).toEqual({ repo: 'acme/api', number: 7 });
    });

    it('refuses a reply that is not exactly one well-formed target', () => {
        const bad = (v: unknown) => {
            const r = parseReplyTarget(v);
            expect(r.ok).toBe(false);
            return r.ok ? '' : r.message;
        };
        expect(bad(null)).toBe('reply must be an object');
        expect(bad([])).toBe('reply must be an object');
        const one = 'reply must name exactly one of github_pr or github_issue';
        expect(bad({})).toBe(one);
        expect(bad({ github_pr: 'a/b#1', github_issue: 'a/b#2' })).toBe(one);
        expect(bad({ linear_issue: 'ISSUE-1' })).toBe(one);
        const form = 'reply.github_pr must be owner/name#number';
        expect(bad({ github_pr: 'a/b' })).toBe(form);
        expect(bad({ github_pr: 'a/b#0' })).toBe(form);
        expect(bad({ github_pr: 7 })).toBe(form);
    });
});

describe('invocationStatusOf', () => {
    const facts = (over: Partial<InvocationThreadFacts> & { status?: string; kind?: string | null }) =>
        ({
            head:
                over.head !== undefined
                    ? over.head
                    : { status: over.status ?? 'running', failureKind: over.kind ?? null },
            questionOpen: over.questionOpen ?? false,
            continues: over.continues ?? false,
        }) as InvocationThreadFacts;

    it('derives each invocation status from the thread facts', () => {
        expect(invocationStatusOf(facts({ head: null }))).toBe('queued');
        expect(invocationStatusOf(facts({ status: 'queued' }))).toBe('queued');
        expect(invocationStatusOf(facts({ status: 'running' }))).toBe('running');
        expect(invocationStatusOf(facts({ status: 'succeeded' }))).toBe('succeeded');
        expect(invocationStatusOf(facts({ status: 'stopped' }))).toBe('canceled');
        expect(invocationStatusOf(facts({ status: 'stopped', questionOpen: true }))).toBe('canceled');
        expect(invocationStatusOf(facts({ status: 'dead' }))).toBe('failed');
        expect(invocationStatusOf(facts({ status: 'failed' }))).toBe('failed');
        expect(invocationStatusOf(facts({ status: 'failed', kind: 'blocked' }))).toBe('blocked');
        expect(invocationStatusOf(facts({ status: 'running', questionOpen: true }))).toBe('question');
        expect(invocationStatusOf(facts({ status: 'failed', continues: true }))).toBe('running');
    });

    it('keeps the invocation statuses the Action waits on', () => {
        expect(INVOCATION_STATUSES).toEqual([
            'queued',
            'running',
            'succeeded',
            'failed',
            'blocked',
            'question',
            'canceled',
        ]);
        expect(SETTLED_INVOCATION_STATUSES).toEqual(['succeeded', 'failed', 'blocked', 'question', 'canceled']);
    });
});

describe('reply comment', () => {
    const view = (over: Partial<AgentReplyView> = {}): AgentReplyView => ({
        invocationId: ID,
        version: 2,
        agentName: 'Fixer',
        status: 'succeeded',
        summary: 'Fixed the flaky test.',
        questions: [],
        prUrl: 'https://github.com/acme/api/pull/7',
        taskUrl: 'https://board.example.test/tasks/t1',
        ...over,
    });

    it('puts the versioned marker on the first line and reads it back', () => {
        const m = '<!-- bellows:invocation:11111111-1111-4111-8111-111111111111 v=3 -->';
        expect(replyMarker(ID, 3)).toBe(m);
        expect(parseReplyMarker(`${m}\nbody`)).toEqual({ invocationId: ID, version: 3 });
        expect(parseReplyMarker(`hello\n${m}`)).toBeNull();
        expect(parseReplyMarker(replyMarker(ID, 0))).toBeNull();
        expect(parseReplyMarker('<!-- bellows:invocation:nope v=1 -->')).toBeNull();
    });

    it('renders the settled reply with summary and links', () => {
        expect(renderAgentReply(view())).toBe(
            [
                replyMarker(ID, 2),
                '**Fixer** · Done',
                '',
                'Fixed the flaky test.',
                '',
                '[Open the task](https://board.example.test/tasks/t1) · [Pull request](https://github.com/acme/api/pull/7)',
            ].join('\n')
        );
        expect(
            renderAgentReply(view({ prUrl: null }))
                .split('\n')
                .at(-1)
        ).toBe('[Open the task](https://board.example.test/tasks/t1)');
        expect(renderAgentReply(view({ status: 'running' }))).not.toContain('Fixed the flaky test.');
    });

    it('renders a question reply with the quoted questions', () => {
        expect(
            renderAgentReply(
                view({
                    status: 'question',
                    summary: null,
                    prUrl: null,
                    questions: ['Which branch?', 'Line one\nLine two'],
                })
            )
        ).toBe(
            [
                replyMarker(ID, 2),
                '**Fixer** · Needs your answer',
                '',
                'The agent asked:',
                '> Which branch?',
                '>',
                '> Line one',
                '> Line two',
                '',
                '[Open the task](https://board.example.test/tasks/t1)',
            ].join('\n')
        );
    });

    it('defuses mentions and comment markers and cuts long text', () => {
        const a = renderAgentReply(
            view({ status: 'failed', summary: 'ping @octocat <!-- bellows:invocation:x v=1 --> done' })
        );
        expect(a).toContain('ping @​octocat  done');
        const b = renderAgentReply(view({ status: 'failed', summary: 'a'.repeat(5000) }));
        expect(b).toContain(`${'a'.repeat(3999)}…`);
        expect(b).not.toContain('a'.repeat(4000));
    });
});
