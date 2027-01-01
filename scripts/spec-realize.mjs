#!/usr/bin/env node
// Asks whether the task volume contract can keep its one `eventually`: is an unclaimed volume deleted whatever the
// environment does, and which assumptions does that take?
//   node scripts/spec-realize.mjs <requirements.yaml>
// A game on a finite graph. Each round the environment picks what the reaper sees, the reaper keeps or requests a
// delete, and the environment picks whether the API server is up. The reaper wins a play that reaches the deletion.
// The environment wins one that never does while it honours every assumption. The game is played twice: by a reaper
// free to do anything the guarantees allow (no win there: no code can keep the promise) and by the decision table.
// Observation: the reaper decides on its listing and its last read, never on whether the delete will arrive.
// A round lists, reads the thread, reads it again and sends (driver/src/reaper.ts); each step can fail on its own.
// A delete is not accepted when the server is down, or when the volume's version moved without a claim.
// Time: a round is a step without a length. The guarantee's `when` holds for the whole play, as "stays" says: a thread
// with a follow-up queued is live, so its volume is kept (R3) and the guarantee is silent until that job ends.
// Exit: 0 the table wins under the assumptions the guarantee names, 1 it does not, 2 usage, or a contract this game
// was not written for.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkContract, readerFor } from '../plugins/dev-toolkit/skills/spec-contract/scripts/spec-requirements.mjs';

/** What the game was written from. A contract that says something else must be read again, not solved. */
const PREMISE = { 'volume.state': 'unclaimed', 'thread.status': ['finalized', 'removed'], 'thread.idle': 'bound' };
const STATEMENTS = {
    A2: 'A reaper keeps running its rounds.',
    A3: 'Each request the reaper keeps making succeeds at last: the API server lists the volume, the board confirms the read of the thread after it and the read right before the delete, and the API server accepts the delete of an unclaimed volume. Until then the volume stays.',
    A4: 'An owed export ends as proved or exhausted.',
    A7: "The board records an attempt's end in the same update that ends it, so a thread with no live job always has a recorded end.",
};

/**
 * How far a round gets: 1 it runs, 2 the volume is listed, 3 the first read confirms, 4 the read before the delete does.
 * Asking for a step is the environment's own doing, so "never asked again" is a choice it makes once: `stuck` is the
 * step no later round gets past. A promise to answer step `k` is then kept by an answer, or by no more questions.
 */
const answers = (k) => (n) => n.got >= k || n.stuck < k - 1;

/**
 * The assumptions as the game reads them, one entry per separate promise.
 * `again`: happens again and again. `quiet`: the environment may only do this finitely often if the volume survives,
 * because of the deletes sent again and again one is accepted.
 * A7 has no entry: R7 starts from a known idle time, and A7 is why a volume past the bound has one.
 */
export const CLAUSES = {
    A2: { says: 'rounds keep running', again: (n) => n.got >= 1 },
    'A3 listing': { says: 'a repeated listing succeeds', again: answers(2) },
    'A3 first read': { says: 'a repeated read after the listing is confirmed', again: answers(3) },
    'A3 last read': { says: 'a repeated read before the delete is confirmed', again: answers(4) },
    'A3 delete': { says: 'a repeated delete is accepted', quiet: (n) => n.sent === true },
    A4: { says: 'an owed export ends', again: (n) => n.at === 'round' && n.export !== 'owed' },
};
/** Weaker than A3, and not enough: the server is up again and again, but perhaps never when a delete is sent. */
export const APART = { says: 'the API server is up again and again', again: (n) => n.up === true };

const ROUNDS = [
    'no round runs',
    'listing fails',
    'first read unconfirmed',
    'last read unconfirmed',
    'last read confirmed',
];
const GONE = 'gone';
const listOf = (value) => (value === undefined ? [] : [value].flat());
const holds = (when, input) => Object.entries(when).every(([id, value]) => listOf(value).includes(input[id]));

/** What the reaper decides on. */
const viewOf = (n) => ({
    'volume.state': 'unclaimed',
    'reaper.listed': 'present',
    'board.read': n.got === 4 ? 'confirmed' : 'unconfirmed',
    'thread.status': n.status,
    'thread.idle': 'bound',
    'thread.whole': n.whole,
    'thread.export': n.export,
});

/** The moves the guarantees leave open. The delete comes first, so a play shown is against an eager reaper. */
function allowedMoves(contract, input) {
    const own = contract.actions.filter((action) => action.by === 'reaper').map((action) => action.id);
    const rules = contract.guarantees.filter((rule) => holds(rule.when, input));
    const musts = rules.map((rule) => listOf(rule.must).filter((id) => own.includes(id))).filter((ids) => ids.length > 0);
    const banned = rules.flatMap((rule) => listOf(rule.must_not));
    return own
        .filter((id) => !banned.includes(id) && musts.every((ids) => ids.includes(id)))
        .sort((a, b) => Number(b === 'request_delete') - Number(a === 'request_delete'));
}

const tableMoves = (contract, by, input) => [
    ...new Set(contract.decisions.filter((row) => row.by === by && holds(row.when, input)).flatMap((r) => listOf(r.then))),
];

/** Every position reachable from the starts, with its moves. The environment's worst choice comes first. */
function buildGame(moves) {
    const nodes = new Map();
    const add = (node) => {
        const id = JSON.stringify(node);
        if (!nodes.has(id)) {
            nodes.set(id, { ...node, id, next: [] });
            nodes.get(id).next = nextOf(node).map(({ to, say }) => ({ to: to === GONE ? GONE : add(to), say }));
        }
        return id;
    };
    const nextOf = ({ at, got, sent, up, ...thread }) => {
        if (at === 'round') {
            const ends = thread.export === 'owed' ? ['owed', 'proved', 'exhausted'] : [thread.export];
            return ends.flatMap((state) => {
                const ended = state === thread.export ? '' : `, export ${state}`;
                const now = { ...thread, export: state };
                const last = now.stuck ?? 4;
                const rounds = ROUNDS.slice(0, last + 1).map((say, far) => ({
                    to: { at: far > 2 ? 'reaper' : 'round', got: far, ...now },
                    say: say + ended,
                }));
                const stops = [0, 1, 2].filter((far) => far < last);
                return [
                    ...rounds,
                    ...stops.map((far) => ({
                        to: { at: 'round', ...now, stuck: far },
                        say: `from now on ${ROUNDS[far]}${ended}`,
                    })),
                ];
            });
        }
        if (at === 'reaper')
            return moves(viewOf({ got, ...thread })).map((move) => ({
                to: { at: 'server', sent: move === 'request_delete', ...thread },
                say: move,
            }));
        return [
            { to: { at: 'round', ...thread }, say: sent ? 'delete not accepted' : 'server down' },
            { to: sent ? GONE : { at: 'round', up: true, ...thread }, say: sent ? 'delete accepted' : 'server up' },
        ];
    };
    const starts = [];
    for (const status of ['finalized', 'removed'])
        for (const whole of [false, true])
            for (const state of ['owed', 'proved', 'exhausted'])
                starts.push(add({ at: 'round', status, whole, export: state }));
    return { nodes, starts };
}

/**
 * The positions from which the environment keeps the volume for ever while it honours the clauses: from some moment on
 * nothing `quiet` happens and everything `again` keeps happening. Three nested fixpoints; `stages` keeps the ranks
 * that `playOf` walks down.
 */
function environmentWins({ nodes }, clauses) {
    const all = [...nodes.values()];
    const quiet = (n) => clauses.some((c) => c.quiet?.(n));
    const agains = clauses.filter((c) => c.again).map((c) => c.again);
    const goals = agains.length > 0 ? agains : [() => true];
    // The environment needs one good move. The reaper must have no other kind.
    const forces = (n, set) => n.next[n.at === 'reaper' ? 'every' : 'some'](({ to }) => set.has(to));

    const stages = [];
    let won = new Set();
    for (;;) {
        const before = won;
        let hold = new Set(nodes.keys());
        let ranks;
        for (;;) {
            ranks = goals.map((goal) => {
                const rank = new Map();
                for (let size = -1; size !== rank.size; ) {
                    size = rank.size;
                    const reached = new Set(rank.keys());
                    for (const n of all) {
                        if (rank.has(n.id)) continue;
                        const step = !quiet(n) && ((goal(n) && forces(n, hold)) || forces(n, reached));
                        if (forces(n, before) || step) rank.set(n.id, rank.size);
                    }
                }
                return rank;
            });
            const kept = new Set([...hold].filter((id) => ranks.every((rank) => rank.has(id))));
            if (kept.size === hold.size) break;
            hold = kept;
        }
        won = hold;
        if (won.size === before.size) return { won, stages, goals, quiet, forces };
        stages.push({ before, hold, ranks });
    }
}

/** One play of the environment's winning strategy against the reaper's first move: the steps, and where they repeat. */
function playOf(game, { stages, goals, quiet, forces }, start) {
    const seen = new Map();
    const steps = [];
    let id = start;
    let goal = 0;
    while (!seen.has(`${goal} ${id}`)) {
        seen.set(`${goal} ${id}`, steps.length);
        const n = game.nodes.get(id);
        const { before, hold, ranks } = stages.find((stage) => stage.hold.has(id));
        const rank = ranks[goal];
        // Walk down to the goal; once there, start on the next one.
        let good = (to) => rank.has(to) && rank.get(to) < rank.get(id);
        if (forces(n, before)) good = (to) => before.has(to);
        else if (goals[goal](n) && !quiet(n) && forces(n, hold)) {
            good = (to) => hold.has(to);
            goal = (goal + 1) % goals.length;
        }
        // The environment takes its shortest way. The reaper is not its to steer: it plays its first move.
        const left = (move) => (n.at === 'reaper' ? 0 : (ranks[goal].get(move.to) ?? 0));
        const { to, say } = n.next.filter((move) => good(move.to)).sort((a, b) => left(a) - left(b))[0];
        steps.push({ node: n, say });
        id = to;
    }
    return { steps, loop: seen.get(`${goal} ${id}`) };
}

/** Shortest play that ends in the deletion, with the environment helping. */
function luckyPlay({ nodes, starts }) {
    const queue = starts.map((id) => ({ id, steps: [] }));
    const seen = new Set(starts);
    for (const { id, steps } of queue) {
        const node = nodes.get(id);
        for (const { to, say } of node.next) {
            const path = [...steps, { node, say }];
            if (to === GONE) return path;
            if (!seen.has(to)) queue.push({ id: to, steps: path });
            seen.add(to);
        }
    }
    return null;
}

/** Who wins from the starts, with a play when it is the environment. */
export function solve(game, clauses) {
    const result = environmentWins(game, clauses);
    const lost = game.starts.filter((id) => result.won.has(id));
    if (lost.length === 0) return { wins: 'reaper' };
    const plays = lost.map((id) => playOf(game, result, id));
    return { wins: 'environment', play: plays.sort((a, b) => a.steps.length - b.steps.length)[0] };
}

/** Why this game does not speak for that contract, or nothing. */
function mismatch(contract) {
    const promises = contract.guarantees.filter((rule) => rule.eventually);
    if (contract.id !== 'task-volume-ownership') return `the game models task-volume-ownership, not ${contract.id}`;
    if (promises.length !== 1) return `the game models one guarantee with \`eventually\`, not ${promises.length}`;
    if (promises[0].eventually !== 'accept_delete' || !isDeepStrictEqual(promises[0].when, PREMISE))
        return `${promises[0].id} is not the promise the game models`;
    for (const id of listOf(promises[0].assumes)) {
        const { statement } = contract.assumptions.find((a) => a.id === id);
        if (STATEMENTS[id] !== statement) return `the game does not model ${id} as it is now worded`;
    }
    return undefined;
}

/** A reaper without a move is a hole in the contract, not a win for the environment. */
function some(moves, why, input) {
    if (moves.length > 0) return moves;
    const at = Object.entries(input).map(([id, value]) => `${id}=${value}`);
    throw new Error(`${why}: ${at.join(', ')}`);
}

export const freeGame = (contract) =>
    buildGame((input) => some(allowedMoves(contract, input), 'the guarantees leave the reaper no move', input));
export const tableGame = (contract) =>
    buildGame((input) => some(tableMoves(contract, 'reaper', input), 'no row of the reaper covers', input));

export function realize(contract) {
    const why = mismatch(contract);
    if (why) throw new Error(why);
    const { id, assumes } = contract.guarantees.find((rule) => rule.eventually);
    const named = Object.keys(CLAUSES).filter((name) => listOf(assumes).includes(name.split(' ')[0]));
    const pick = (names) => names.map((name) => CLAUSES[name]);

    const free = freeGame(contract);
    const table = tableGame(contract);
    const accepted = isDeepStrictEqual(tableMoves(contract, 'api_server', { 'volume.state': 'unclaimed' }), [
        'accept_delete',
    ]);
    return {
        id,
        named,
        accepted,
        lucky: luckyPlay(free),
        alone: solve(free, []),
        any: solve(free, pick(named)),
        table: solve(table, pick(named)),
        without: named.map((name) => ({ name, ...solve(free, pick(named.filter((other) => other !== name))) })),
        apart: solve(free, [...pick(named.filter((name) => name !== 'A3 delete')), APART]),
    };
}

const showStart = ({ status, whole, export: state }) =>
    `thread ${status}, ${whole ? 'whole' : 'not whole'}, export ${state}`;
const showSteps = (steps) => steps.map(({ say }) => say).join(' -> ');
function showPlay({ steps, loop }) {
    const first = loop > 0 ? `${showSteps(steps.slice(0, loop))} -> ` : '';
    return `from (${showStart(steps[0].node)}): ${first}for ever [${showSteps(steps.slice(loop))}]`;
}

export function main(files, print = console.log) {
    if (files.length !== 1) {
        print('usage: node scripts/spec-realize.mjs <requirements.yaml>');
        return 2;
    }
    const [file] = files;
    let result;
    try {
        const { errors, contract } = checkContract(readFileSync(file, 'utf8'), readerFor(file));
        if (!contract) {
            for (const { line, col, message } of errors) print(`${file}:${line}:${col}: error: ${message}`);
            return 2;
        }
        result = realize(contract);
    } catch (e) {
        print(`${file}: error: ${e instanceof Error ? e.message : e}`);
        return 2;
    }
    const { id, named, accepted, lucky, alone, any, table, without, apart } = result;
    const verdict = (name, { wins, play }) => {
        print(`${name}: ${wins === 'reaper' ? 'deleted, whatever else happens' : 'can be kept for ever'}`);
        if (play) print(`  ${showPlay(play)}`);
    };
    print(`${id} starts from a known idle time, which A7 provides, so A7 is not part of the game`);
    print(`${id} can succeed: ${lucky ? showSteps(lucky) : 'never'}`);
    verdict('no assumption', alone);
    verdict(`the best reaper the guarantees allow, with ${named.join(', ') || 'none'}`, any);
    verdict('the decision table, with the same', table);
    for (const { name, ...rest } of without) verdict(`without ${name} (${CLAUSES[name].says})`, rest);
    verdict(`with only "${APART.says}" for A3 delete`, apart);
    if (!accepted) print(`${file}: the api_server rows do not accept a delete of an unclaimed volume`);
    return accepted && any.wins === 'reaper' && table.wins === 'reaper' ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
    process.exitCode = main(process.argv.slice(2));
