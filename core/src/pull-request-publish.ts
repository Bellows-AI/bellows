/** GitHub's limits on a pull request's text: what `publish_pull_request` accepts before GitHub is asked. */
export const MAX_PR_TITLE_CHARS = 256;
export const MAX_PR_BODY_CHARS = 65_536;

/** What `publish_pull_request` did: opened the task branch's pull request, or rewrote the one already open. */
export const PR_PUBLISH_ACTIONS = ['created', 'updated'] as const;
export type PrPublishAction = (typeof PR_PUBLISH_ACTIONS)[number];
