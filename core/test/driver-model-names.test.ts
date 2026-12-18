import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MODEL_CREDENTIAL_NAMES } from '../src/model-providers.js';

describe('the driver’s RUNNER_ENV refusal', () => {
    it('the driver refuses every model credential name in RUNNER_ENV', () => {
        const source = readFileSync(new URL('../../driver/src/config.ts', import.meta.url), 'utf8');
        const list = /const RUNNER_ENV_REFUSED_MODEL = \[([^\]]*)\]/.exec(source)?.[1] ?? '';
        for (const name of MODEL_CREDENTIAL_NAMES) expect(list).toContain(`'${name}'`);
    });
});
