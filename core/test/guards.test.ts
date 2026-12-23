import { describe, expect, it } from 'vitest';
import { agentParamNamesOf, agentPlaceholdersOf } from '../src/entries/contract.js';
import { isRecord } from '../src/entries/guards.js';

describe('isRecord', () => {
    it.each([[{}], [{ a: 1 }], [Object.create(null)]])('takes a JSON object: %j', (value) => {
        expect(isRecord(value)).toBe(true);
    });

    it.each([[null], [undefined], [[]], [[{ a: 1 }]], ['{}'], [1]])('refuses anything else: %j', (value) => {
        expect(isRecord(value)).toBe(false);
    });
});

describe('the placeholders of an agent template', () => {
    it('names each parameter in order, spaces inside the braces allowed', () => {
        expect(agentParamNamesOf('{{param.issue}} then {{ param.repo-name }}')).toEqual({
            names: ['issue', 'repo-name'],
        });
        expect(agentParamNamesOf('no placeholder')).toEqual({ names: [] });
    });

    it.each(['{{issue}}', '{{param.}}', '{{param.Bad}}', '{{}}'])('names %s as the first bad placeholder', (bad) => {
        expect(agentParamNamesOf(`{{param.ok}} ${bad}`)).toEqual({ bad });
        expect(agentPlaceholdersOf(bad)).toEqual([{ text: bad, param: null }]);
    });
});
