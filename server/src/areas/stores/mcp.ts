import type { Sql } from 'postgres';
import { createUploadCapabilityStore } from '../../attachments/upload-capability-store.js';
import { createOAuthStore } from '../../auth/oauth-store.js';

/** The stores the MCP surface adds: the OAuth server's, and the single-use attachment upload capabilities'. */
export const mcpStores = (db: { sql: Sql; ready: Promise<unknown> }) => ({
    oauth: createOAuthStore(db),
    uploadCapabilities: createUploadCapabilityStore(db),
});
