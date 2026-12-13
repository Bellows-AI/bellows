import { ADMIN_ROLE } from './roles.js';

/** The comment trigger's shared vocabulary (docs/agent-triggers.md): kinds, targets, permissions, the grammar and its pure helpers. */
export const AGENT_COMMENT_MENTION = 'bellows';
/** `linear_comment` is reserved: no route accepts it yet (an open enum, validated in code). */
export const AGENT_TRIGGER_KINDS = ['github_comment', 'linear_comment'] as const;
export type AgentTriggerKind = (typeof AGENT_TRIGGER_KINDS)[number];
/** The kinds the routes accept today. */
export const AGENT_TRIGGER_ACTIVE_KINDS = ['github_comment'] as const;
export const AGENT_TRIGGER_TARGETS = ['pr', 'issue', 'both'] as const;
export type AgentTriggerTarget = (typeof AGENT_TRIGGER_TARGETS)[number];
/** Ordered lowest to highest: the index is the rank. */
export const AGENT_TRIGGER_PERMISSIONS = ['read', 'triage', 'write', 'maintain', ADMIN_ROLE] as const;
export type AgentTriggerPermission = (typeof AGENT_TRIGGER_PERMISSIONS)[number];
export const AGENT_TRIGGER_COMMAND = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const AGENT_TRIGGER_MAX_REPOS = 20;
/** Input keys that carry text written outside the agent's configuration. */
export const AGENT_COMMENT_EXTERNAL_KEYS = ['title', 'body', 'labels', 'comment'] as const;

export interface AgentTriggerWrite {
    kind: AgentTriggerKind;
    on: AgentTriggerTarget;
    /** Lower-case `owner/name`, a subset of the agent's repositories. */
    repos: string[];
    command: string;
    minPermission: AgentTriggerPermission;
    enabled: boolean;
}

export interface AgentTriggerView extends AgentTriggerWrite {
    id: string;
    agentId: string;
    createdAt: string;
    updatedAt: string;
}

export interface AgentComment {
    command: string;
    rest: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const QUOTE = /^ {0,3}>/;
const MENTION = new RegExp(
    `^ {0,3}@${AGENT_COMMENT_MENTION}[ \\t]+([a-z0-9][a-z0-9-]{0,62})(?=[ \\t]|$)[ \\t]*(.*)$`,
    'i'
);

/**
 * `@bellows <command> <rest>`: the first line outside a fenced block and a quote that starts with the mention.
 * The command is lower-case; `rest` is that line's remainder plus every later line, trimmed. Null when no line matches.
 */
export function parseAgentComment(body: string): AgentComment | null {
    const lines = body.split(/\r\n|\r|\n/);
    let fence: { char: string; length: number } | null = null;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] as string;
        const marker = FENCE.exec(line)?.[1];
        if (fence !== null) {
            if (
                marker !== undefined &&
                marker.startsWith(fence.char) &&
                marker.length >= fence.length &&
                line.trim() === marker
            ) {
                fence = null;
            }
            continue;
        }
        if (marker !== undefined) {
            fence = { char: marker.charAt(0), length: marker.length };
            continue;
        }
        if (QUOTE.test(line)) continue;
        const found = MENTION.exec(line);
        if (found === null) continue;
        const rest = [found[2] as string, ...lines.slice(index + 1)].join('\n').trim();
        return { command: (found[1] as string).toLowerCase(), rest };
    }
    return null;
}

/** A GitHub App or bot account: `user.type` is `Bot`, or the login ends in `[bot]`. */
export function isBotAuthor(login: string, type: string | null): boolean {
    return type === 'Bot' || /\[bot\]$/i.test(login);
}

/** The rank of a GitHub permission label: `none` is -1, an unknown label null. */
export function permissionRank(label: string): number | null {
    if (label === 'none') return -1;
    const index = (AGENT_TRIGGER_PERMISSIONS as readonly string[]).indexOf(label);
    return index === -1 ? null : index;
}

/** The declared external-text parameters that are not flagged `untrusted`. */
export function untrustedInputGaps(params: readonly { name: string; untrusted?: boolean | undefined }[]): string[] {
    return params
        .filter((p) => (AGENT_COMMENT_EXTERNAL_KEYS as readonly string[]).includes(p.name) && p.untrusted !== true)
        .map((p) => p.name);
}
