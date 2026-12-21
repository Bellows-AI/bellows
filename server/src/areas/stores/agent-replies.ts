import { createIssueCommentClient } from '../../github/issue-comment.js';
import { createAgentReplyStore } from '../../agent-replies/reply-store.js';
import type { OrgStoreContext } from './context.js';

/** The org's agent replies, and the comment client over its GitHub App installation (absent offline). */
export const agentReplyStores = ({ sql, orgId, ready, config, tokens }: OrgStoreContext) => ({
    agentReplies: createAgentReplyStore({ sql, orgId, ready }),
    agentReplyComments:
        config.github.mode !== 'none' && tokens
            ? createIssueCommentClient({ apiUrl: config.github.apiUrl, tokens })
            : undefined,
});
