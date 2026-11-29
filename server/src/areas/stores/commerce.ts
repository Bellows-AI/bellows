import type { Sql } from 'postgres';
import { createCommercePlanWriter } from '../../db/commerce-plan-writer.js';
import { createCommerceStore } from '../../db/commerce-store.js';
import type { OrgStoreContext } from './context.js';

/** The usage outbox and the pushed plan, only when COMMERCE_ENABLED. */
export const commerceStores = ({ sql, orgId, ready, config }: OrgStoreContext) => ({
    commerce: config.commerce.enabled ? createCommerceStore({ sql, orgId, ready }) : undefined,
});

/** The plan writer the commerce webhook route pushes through. */
export const commercePlanWriter = (db: { sql: Sql; ready: Promise<unknown> }) => createCommercePlanWriter(db);
