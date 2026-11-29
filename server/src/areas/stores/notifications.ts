import { createNotificationOutboxStore } from '../../notifications/outbox-store.js';
import { createNotificationSubscriptionStore } from '../../notifications/subscription-store.js';
import type { OrgStoreContext } from './context.js';

/** The org's notification subscriptions and outbox. */
export const notificationStores = ({ sql, orgId, ready, secrets, secretLog }: OrgStoreContext) => ({
    notificationSubscriptions: createNotificationSubscriptionStore({ sql, orgId, ready, secrets, secretLog }),
    notificationOutbox: createNotificationOutboxStore({ sql, orgId, ready, secrets }),
});
