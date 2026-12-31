// This contract's own check for `contract.sh evidence`: the game behind its `eventually`, every play of one finite graph.
import { fileURLToPath } from 'node:url';
import { main } from '../../scripts/spec-realize.mjs';

const isTimed = (rule) => rule.eventually !== undefined;

export default {
    'cleanup game': {
        tool: 'scripts/spec-realize.mjs',
        inputs: [fileURLToPath(new URL('../../scripts/spec-realize.mjs', import.meta.url))],
        rules: isTimed,
        run(contract, file) {
            const lines = [];
            const code = main([file], (line) => lines.push(line));
            const answer =
                code === 0
                    ? { outcome: 'proved', bounds: 'every play of the finite game; a round has no length' }
                    : { outcome: code === 1 ? 'violated' : 'failed', detail: lines.join(' | ') };
            return contract.guarantees.filter(isTimed).map(({ id }) => ({ requirement: id, ...answer }));
        },
    },
};
