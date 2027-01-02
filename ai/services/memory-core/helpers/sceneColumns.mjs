/**
 * @module ai/services/memory-core/helpers/sceneColumns
 * @summary Pure projection of one viewer's graph rows into the columnar answer of `get_graph_scene`.
 *
 * A graph has hundreds of thousands of nodes and over a million relations, so everything here works on numbers.
 * A node is its place among the ids. A relation is three numbers, the places of its source and its target and that of
 * its type's name. They stay three: one number made of them would be rounded in a large graph, and relations lost.
 */

const
    EPHEMERAL_KINDS = new Set([
        'AGENT_TURN_PRESENCE',
        'COMMUNITY_ACTIVITY',
        'MESSAGE',
        'OPERATOR_PRESENCE',
        'SEAT_SLEEP',
        'WAKE_SUBSCRIPTION'
    ]),
    MESSAGE_ROUTING_TYPES = new Set([
        'DELIVERED_TO',
        'IN_REPLY_TO',
        'SENT_BY',
        'SENT_TO'
    ]);

/**
 * @summary Orders two texts by their code units, the order of the relations and of the nodes after a cut.
 * @param {String} a
 * @param {String} b
 * @returns {Number}
 */
export const compareCodeUnits = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/**
 * @summary Orders two texts by their bytes as SQLite does, the order of the nodes in a whole answer. It differs from
 * {@link compareCodeUnits} only for characters beyond U+FFFF.
 * @param {String} a
 * @param {String} b
 * @returns {Number}
 */
const compareBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * @summary Orders items by a whole number that each of them has, and keeps their order where it is the same.
 *
 * It counts and compares nothing, so a million items take a few milliseconds.
 * @param {Uint32Array} items
 * @param {Number} limit Every number is below it.
 * @param {Function} numberOf `(item) → Number`
 * @returns {Uint32Array}
 */
function orderBy(items, limit, numberOf) {
    const
        next    = new Uint32Array(limit + 1),
        ordered = new Uint32Array(items.length);

    items.forEach(item => {next[numberOf(item) + 1]++});

    for (let number = 1; number < limit; number++) {
        next[number] += next[number - 1]
    }

    items.forEach(item => {ordered[next[numberOf(item)]++] = item});

    return ordered
}

/**
 * @summary Picks the `max` items with the lowest score, the earlier one on a tie, and answers them in their own order.
 * @param {Uint32Array} items Ascending.
 * @param {Number} max
 * @param {Number} limit Every score is below it.
 * @param {Function} scoreOf `(item) → Number`, a whole number.
 * @returns {Uint32Array}
 */
const pickLowest = (items, max, limit, scoreOf) => orderBy(items, limit, scoreOf).subarray(0, max).sort();

/**
 * @summary Cuts the rows to the budget and writes them as columns.
 *
 * The shape and what each column means stand on {@link Neo.ai.services.memory-core.GraphService#readSceneGraph},
 * which reads the rows. The dictionaries are built from the kept rows only.
 *
 * Both cuts keep the team's work ahead of its traffic. Nodes: the ephemeral kinds go first, then the least
 * connected. Relations: three tiers, and within the one that is cut the degree of both ends decides.
 *
 * Tier 0: neither end is ephemeral (structural & knowledge spine).
 * Tier 1: one ephemeral end, linked by a cross-reference (e.g. `TAGGED_CONCEPT`, `REFERENCES_TICKET`).
 * Tier 2: mailbox routing, and everything between two ephemeral nodes.
 * @param {Object} options
 * @param {Object} options.budget `{maxNodes, maxEdges}`.
 * @param {Object[]} options.nodes Visible nodes, their ids in the order of {@link compareCodeUnits}.
 * @param {Number[]} options.relations Visible relations as `[source, target, type, …]`, indices into `nodes` and `types`, in any order.
 * @param {Object} options.sources The property each kind's `lastActivityAt` was read from.
 * @param {String[]} options.types The name of each relation type.
 * @param {Function} options.yieldThread Resolves once other work of the process had its turn. Awaited between the steps.
 * @returns {Promise<Object>} `{kinds, types, actors, states, activitySources, nodes, edges, counts, budget, truncated}`.
 */
export async function toSceneColumns({budget, nodes, relations, sources, types, yieldThread}) {
    const
        names     = [...types].sort(compareCodeUnits),
        nameOf    = types.map(type => names.indexOf(type)),
        isRouting = names.map(name => MESSAGE_ROUTING_TYPES.has(name)),
        ephemeral = Uint8Array.from(nodes, ({kind}) => EPHEMERAL_KINDS.has(kind) ? 1 : 0),
        degree    = new Uint32Array(nodes.length),
        isSame    = (a, b) => relations[a] === relations[b] && relations[a + 1] === relations[b + 1] && relations[a + 2] === relations[b + 2];

    // A relation is where its three numbers begin.
    let rows = new Uint32Array(relations.length / 3).map((row, index) => index * 3);

    // By type, by target, by source: the last order counts most, so doubles end up side by side.
    for (const [limit, numberOf] of [
        [names.length, row => nameOf[relations[row + 2]]],
        [nodes.length, row => relations[row + 1]],
        [nodes.length, row => relations[row]]
    ]) {
        rows = orderBy(rows, limit, numberOf);
        await yieldThread()
    }

    rows = rows.filter((row, index) => index === 0 || !isSame(row, rows[index - 1]));

    const
        source = rows.map(row => relations[row]),
        target = rows.map(row => relations[row + 1]),
        type   = rows.map(row => nameOf[relations[row + 2]]);

    source.forEach(place => {degree[place]++});
    target.forEach(place => {degree[place]++});
    await yieldThread();

    const
        most     = degree.reduce((a, b) => Math.max(a, b), 0),
        places   = Uint32Array.from(nodes, (node, place) => place),
        answered = nodes.length > budget.maxNodes
            ? pickLowest(places, budget.maxNodes, 2 * (most + 1), place => ephemeral[place] * (most + 1) + most - degree[place])
            : [...places].sort((a, b) => compareBytes(nodes[a].id, nodes[b].id)),
        position = new Int32Array(nodes.length).fill(-1);

    answered.forEach((place, index) => {position[place] = index});

    let edges = rows.map((row, index) => index).filter(edge => position[source[edge]] >= 0 && position[target[edge]] >= 0);

    await yieldThread();

    if (edges.length > budget.maxEdges) {
        const tierOf = edge => {
            const ephemeralEnds = ephemeral[source[edge]] + ephemeral[target[edge]];

            return ephemeralEnds === 0 ? 0 : ephemeralEnds === 1 && !isRouting[type[edge]] ? 1 : 2
        };

        edges = pickLowest(edges, budget.maxEdges, 3 * (2 * most + 1), edge =>
            tierOf(edge) * (2 * most + 1) + 2 * most - degree[source[edge]] - degree[target[edge]]);
        await yieldThread()
    }

    const
        dictionary = () => {
            const list = [], index = new Map();

            return {list, code: value => index.get(value) ?? (index.set(value, list.length), list.push(value) - 1)}
        },
        kinds      = dictionary(),
        typeNames  = dictionary(),
        actors     = dictionary(),
        states     = dictionary(),
        kept       = Array.from(answered, place => nodes[place]),
        flat       = new Array(edges.length * 3),
        linked     = new Uint8Array(kept.length);

    edges.forEach((edge, index) => {
        const from = position[source[edge]], to = position[target[edge]];

        flat[index * 3]     = from;
        flat[index * 3 + 1] = to;
        flat[index * 3 + 2] = typeNames.code(names[type[edge]]);
        linked[from] = linked[to] = 1
    });
    await yieldThread();

    return {
        kinds          : kinds.list,
        types          : typeNames.list,
        actors         : actors.list,
        states         : states.list,
        activitySources: Object.fromEntries(Object.entries(sources).map(([kind, field]) => [kind, {field, sourceCapturedAt: null}])),
        nodes          : {
            ids            : kept.map(node => node.id),
            kinds          : kept.map(node => kinds.code(node.kind)),
            labels         : kept.map(node => node.label),
            authoredBy     : kept.map(node => node.authoredBy === null ? -1 : actors.code(node.authoredBy)),
            assignedTo     : kept.map(node => node.assignedTo === null ? null : node.assignedTo.map(actors.code)),
            memoryOf       : kept.map(node => node.memoryOf === null ? -1 : actors.code(node.memoryOf)),
            state          : kept.map(node => node.state === null ? -1 : states.code(node.state)),
            gravityWell    : kept.map(node => node.gravityWell),
            strategicWeight: kept.map(node => node.strategicWeight),
            lastActivityAt : kept.map(node => node.lastActivityAt)
        },
        edges    : flat,
        counts   : {nodes: kept.length, edges: edges.length, unlinked: kept.length - linked.reduce((sum, value) => sum + value, 0)},
        budget,
        truncated: {nodes: kept.length < nodes.length, edges: edges.length < rows.length}
    };
}
