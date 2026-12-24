/**
 * @module ai/services/memory-core/helpers/sceneColumns
 * @summary Pure projection of one viewer's graph rows into the columnar answer of `get_graph_scene`.
 */

/**
 * @summary Cuts the rows to the budget and writes them as columns.
 *
 * The shape and what each column means stand on {@link Neo.ai.services.memory-core.GraphService#readSceneGraph},
 * which reads the rows. The dictionaries are built from the kept rows only.
 * @param {Object} options
 * @param {Object} options.budget `{maxNodes, maxEdges}`.
 * @param {Map<String, Number>} options.degree Visible edges per node id.
 * @param {Map<String, Object>} options.links Visible edges, one per source, target and type.
 * @param {Object} options.sources The property each kind's `lastActivityAt` was read from.
 * @param {Map<String, Object>} options.visible Visible nodes by id.
 * @returns {Object} `{kinds, types, actors, states, activitySources, nodes, edges, counts, budget, truncated}`.
 */
export function toSceneColumns({budget, degree, links, sources, visible}) {
    let nodes = [...visible.values()],
        edges = [...links.keys()].sort().map(key => links.get(key));

    if (nodes.length > budget.maxNodes) {
        const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

        nodes = nodes
            .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || byId(a, b))
            .slice(0, budget.maxNodes)
            .sort(byId);

        const kept = new Set(nodes.map(node => node.id));

        edges = edges.filter(edge => kept.has(edge.source) && kept.has(edge.target))
    }

    edges = edges.slice(0, budget.maxEdges);

    const
        dictionary = () => {
            const list = [], index = new Map();

            return {list, code: value => index.get(value) ?? (index.set(value, list.length), list.push(value) - 1)}
        },
        kinds      = dictionary(),
        types      = dictionary(),
        actors     = dictionary(),
        states     = dictionary(),
        position   = new Map(nodes.map((node, index) => [node.id, index])),
        flat       = new Array(edges.length * 3),
        linked     = new Set();

    edges.forEach(({source, target, type}, index) => {
        flat[index * 3]     = position.get(source);
        flat[index * 3 + 1] = position.get(target);
        flat[index * 3 + 2] = types.code(type);
        linked.add(source).add(target)
    });

    return {
        kinds          : kinds.list,
        types          : types.list,
        actors         : actors.list,
        states         : states.list,
        activitySources: Object.fromEntries(Object.entries(sources).map(([kind, field]) => [kind, {field, sourceCapturedAt: null}])),
        nodes          : {
            ids            : nodes.map(node => node.id),
            kinds          : nodes.map(node => kinds.code(node.kind)),
            labels         : nodes.map(node => node.label),
            authoredBy     : nodes.map(node => node.authoredBy === null ? -1 : actors.code(node.authoredBy)),
            assignedTo     : nodes.map(node => node.assignedTo === null ? null : node.assignedTo.map(actors.code)),
            memoryOf       : nodes.map(node => node.memoryOf === null ? -1 : actors.code(node.memoryOf)),
            state          : nodes.map(node => node.state === null ? -1 : states.code(node.state)),
            gravityWell    : nodes.map(node => node.gravityWell),
            strategicWeight: nodes.map(node => node.strategicWeight),
            lastActivityAt : nodes.map(node => node.lastActivityAt)
        },
        edges    : flat,
        counts   : {nodes: nodes.length, edges: edges.length, unlinked: nodes.length - linked.size},
        budget,
        truncated: {nodes: nodes.length < visible.size, edges: edges.length < links.size}
    };
}
