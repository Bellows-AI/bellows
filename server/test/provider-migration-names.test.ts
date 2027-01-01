import { describe, expect, it } from 'vitest';
import { PROVIDER_NAME } from '../src/db/executor-provider-plan.js';
import { badConnectionName } from '../src/provider-keys/connection-name.js';

/** The provider-migration data step names the connections it makes: every such name, with its dedup suffix, follows the route's name rules. */
describe('the provider migration’s connection names', () => {
    it('pass the same rules a member-chosen name does, braces included', () => {
        for (const base of Object.values(PROVIDER_NAME)) {
            expect(badConnectionName(base), base).toBeNull();
            expect(badConnectionName(`${base} 2`), base).toBeNull();
        }
    });
});
