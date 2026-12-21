import { taskTitleFromCommand } from './task-title.js';

/** The machine event a finished replay root writes (docs/replays.md). */
export const REPLAY_FINISHED_KIND = 'replay.finished';

export const NOTIFICATION_KINDS = [
    'task.ready',
    'task.blocked',
    'task.question',
    'task.admin_action',
    'task.failed',
    'task.canceled',
    REPLAY_FINISHED_KIND,
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const MACHINE_NOTIFICATION_KINDS = [REPLAY_FINISHED_KIND] as const;
export type MachineNotificationKind = (typeof MACHINE_NOTIFICATION_KINDS)[number];
export type PersonNotificationKind = Exclude<NotificationKind, MachineNotificationKind>;
export const PERSON_NOTIFICATION_KINDS = NOTIFICATION_KINDS.filter(
    (kind): kind is PersonNotificationKind => !(MACHINE_NOTIFICATION_KINDS as readonly string[]).includes(kind)
);
export const isMachineKind = (kind: NotificationKind): kind is MachineNotificationKind =>
    (MACHINE_NOTIFICATION_KINDS as readonly string[]).includes(kind);

export const WEBHOOK_CHANNEL = 'webhook';
/** The event kinds a channel carries: the webhook channel the machine kinds, every other channel the person kinds. */
export const kindsOfChannel = (channel: string): readonly NotificationKind[] =>
    channel === WEBHOOK_CHANNEL ? MACHINE_NOTIFICATION_KINDS : PERSON_NOTIFICATION_KINDS;

export const REPLAY_FINISHED_STATUSES = ['succeeded', 'failed', 'dead', 'stopped'] as const;
export type ReplayFinishedStatus = (typeof REPLAY_FINISHED_STATUSES)[number];
/** What a `replay.finished` event says: the source (null once deleted), the final status, whether the start commit is exact. */
export interface ReplayFinished {
    sourceId: string | null;
    status: ReplayFinishedStatus;
    startExact: boolean;
}

export const ADMIN_ACTIONS = ['follow-up', 'retry', 'wait-poke', 'wait-cancel'] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

/** A user snapshot on an event: the id and the login as of emission. */
export interface NotificationUser {
    id: string;
    login: string | null;
}

/** A `notification_event` row, as the columns read in camelCase; the command is the raw one. */
export interface NotificationEventRow {
    id: string;
    kind: NotificationKind;
    orgId: string;
    jobId: string;
    rootJobId: string;
    repo: string | null;
    workflow: string | null;
    command: string;
    reason: string | null;
    prUrl: string | null;
    /** The asking question's id and its texts in ask order; null for every kind but task.question. */
    questionId: string | null;
    questions: string[] | null;
    /** task.admin_action only: what the admin did, and who did it to whose task; null for every other kind. */
    action: AdminAction | null;
    actor: NotificationUser | null;
    author: NotificationUser | null;
    occurredAt: string;
    replay?: ReplayFinished | null;
}

/** What a delivery stage sends: the row with its title derived and a link to the thread. */
export interface NotificationEvent {
    id: string;
    kind: NotificationKind;
    orgId: string;
    jobId: string;
    threadId: string;
    repo: string | null;
    workflow: string | null;
    title: string;
    reason: string | null;
    prUrl: string | null;
    link: string;
    questionId: string | null;
    questions: string[] | null;
    action: AdminAction | null;
    actor: NotificationUser | null;
    author: NotificationUser | null;
    occurredAt: string;
    replay?: ReplayFinished | null;
}

export function notificationEventOf(row: NotificationEventRow, publicUrl: string): NotificationEvent {
    return {
        id: row.id,
        kind: row.kind,
        orgId: row.orgId,
        jobId: row.jobId,
        threadId: row.rootJobId,
        repo: row.repo,
        workflow: row.workflow,
        title: taskTitleFromCommand(row.command),
        reason: row.reason,
        prUrl: row.prUrl,
        link: new URL(`/tasks/${row.rootJobId}`, publicUrl).toString(),
        questionId: row.questionId,
        questions: row.questions,
        action: row.action,
        actor: row.actor,
        author: row.author,
        occurredAt: row.occurredAt,
        ...(row.replay ? { replay: row.replay } : {}),
    };
}

export const SEND_RETRYABLE_REASONS = [
    'transport',
    'rate-limited',
    'upstream-error',
    'aborted',
    'unknown-kind',
    'connector-threw',
    'malformed-result',
    'credential-unavailable',
] as const;
export type SendRetryableReason = (typeof SEND_RETRYABLE_REASONS)[number];

export const SEND_PERMANENT_REASONS = ['config-invalid', 'destination-refused', 'payload-refused'] as const;
export type SendPermanentReason = (typeof SEND_PERMANENT_REASONS)[number];

/** What one send attempt came to. Closed reasons only, no free text, so a result is safe to log and store. */
export type SendResult =
    | { status: 'delivered'; externalId?: string }
    | { status: 'retryable'; reason: SendRetryableReason; retryAfterMs?: number }
    | { status: 'permanent'; reason: SendPermanentReason };

const SEND_KEYS: Record<string, readonly string[]> = {
    delivered: ['status', 'externalId'],
    retryable: ['status', 'reason', 'retryAfterMs'],
    permanent: ['status', 'reason'],
};

/** True only for a well-formed SendResult: known status, closed reason for that status, no other field. */
export function isSendResult(value: unknown): value is SendResult {
    if (typeof value !== 'object' || value === null) return false;
    const o = value as Record<string, unknown>;
    const status = o.status;
    if (typeof status !== 'string' || !Object.hasOwn(SEND_KEYS, status)) return false;
    if (!Object.keys(o).every((k) => SEND_KEYS[status]!.includes(k))) return false;
    if (status === 'delivered')
        return o.externalId === undefined || (typeof o.externalId === 'string' && o.externalId !== '');
    const reasons: readonly unknown[] = status === 'retryable' ? SEND_RETRYABLE_REASONS : SEND_PERMANENT_REASONS;
    if (!reasons.includes(o.reason)) return false;
    return (
        o.retryAfterMs === undefined ||
        (typeof o.retryAfterMs === 'number' && Number.isFinite(o.retryAfterMs) && o.retryAfterMs >= 0)
    );
}
