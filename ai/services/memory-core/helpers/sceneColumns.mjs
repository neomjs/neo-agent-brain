/**
 * @module ai/services/memory-core/helpers/sceneColumns
 * @summary Pure projection of one viewer's graph rows into the columnar answer of `get_graph_scene`.
 *
 * A graph has hundreds of thousands of nodes and over a million relations, so everything here works on numbers.
 * A node is its place among the ids. A relation is one key made of the places of its source, its target and its
 * type's name: sorted keys are sorted relations, and doubles lie side by side.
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
 * @summary Orders two texts by their code units, the order of every list in a scene.
 * @param {String} a
 * @param {String} b
 * @returns {Number}
 */
export const compareCodeUnits = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/**
 * @summary Picks the `max` items with the lowest score, the earlier one on a tie, and answers them in their own order.
 * @param {Number} length How many items there are. An item is its index.
 * @param {Number} max
 * @param {Function} scoreOf `(index) → Number`, a whole number.
 * @returns {Uint32Array} The picked indices, ascending.
 */
function pickLowest(length, max, scoreOf) {
    const scores = new Float64Array(length);

    for (let index = 0; index < length; index++) {
        scores[index] = scoreOf(index) * length + index
    }

    return Uint32Array.from(scores.sort().subarray(0, max), score => score % length).sort()
}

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
 * @param {Object[]} options.nodes Visible nodes, in the order of their ids.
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
        degree    = new Uint32Array(nodes.length);

    let keys = new Float64Array(relations.length / 3);

    for (let index = 0; index < keys.length; index++) {
        keys[index] = (relations[index * 3] * nodes.length + relations[index * 3 + 1]) * names.length + nameOf[relations[index * 3 + 2]]
    }

    keys.sort();
    keys = keys.filter((key, index) => key !== keys[index - 1]);
    await yieldThread();

    const
        source = new Uint32Array(keys.length),
        target = new Uint32Array(keys.length),
        type   = new Uint32Array(keys.length);

    keys.forEach((key, index) => {
        const ends = Math.floor(key / names.length);

        source[index] = Math.floor(ends / nodes.length);
        target[index] = ends % nodes.length;
        type[index]   = key % names.length;

        degree[source[index]]++;
        degree[target[index]]++
    });
    await yieldThread();

    const
        most     = degree.reduce((a, b) => Math.max(a, b), 0),
        places   = Uint32Array.from(nodes, (node, place) => place),
        answered = nodes.length > budget.maxNodes
            ? pickLowest(nodes.length, budget.maxNodes, place => ephemeral[place] * (most + 1) + most - degree[place])
            : places,
        position = new Int32Array(nodes.length).fill(-1);

    answered.forEach((place, index) => {position[place] = index});

    let edges = Uint32Array.from(keys, (key, index) => index).filter(edge => position[source[edge]] >= 0 && position[target[edge]] >= 0);

    await yieldThread();

    if (edges.length > budget.maxEdges) {
        const tierOf = edge => {
            const ephemeralEnds = ephemeral[source[edge]] + ephemeral[target[edge]];

            return ephemeralEnds === 0 ? 0 : ephemeralEnds === 1 && !isRouting[type[edge]] ? 1 : 2
        };

        edges = pickLowest(edges.length, budget.maxEdges, index => {
            const edge = edges[index];

            return tierOf(edge) * (2 * most + 1) + 2 * most - degree[source[edge]] - degree[target[edge]]
        }).map(index => edges[index]);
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
        truncated: {nodes: kept.length < nodes.length, edges: edges.length < keys.length}
    };
}
