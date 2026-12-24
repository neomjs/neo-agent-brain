/**
 * @module ai/services/memory-core/helpers/sceneColumns
 * @summary Pure projection of one viewer's graph rows into the columnar answer of `get_graph_scene`.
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
    ]),
    compareCodeUnits = (a, b) => a < b ? -1 : a > b ? 1 : 0,
    byId             = (a, b) => compareCodeUnits(a.id, b.id),
    byEdgeKey        = (a, b) =>
        compareCodeUnits(a.source, b.source) ||
        compareCodeUnits(a.target, b.target) ||
        compareCodeUnits(a.type ?? '', b.type ?? '');

/**
 * @summary Assigns a truncation priority tier to a scene edge so structural knowledge edges survive before
 * ephemeral messaging fan-out when `edges.length > budget.maxEdges`.
 *
 * Tier 0: neither endpoint is an ephemeral messaging/telemetry kind (structural & knowledge spine).
 * Tier 1: one ephemeral endpoint linked by a non-routing cross-reference (e.g. `TAGGED_CONCEPT`, `REFERENCES_TICKET`).
 * Tier 2: pure mailbox routing (`DELIVERED_TO`, `SENT_TO`, `SENT_BY`, `IN_REPLY_TO`) or ephemeral-to-ephemeral edges.
 * @param {Object} edge
 * @param {Map<String, Object>} visible Visible nodes by id.
 * @returns {Number} Priority tier (`0`, `1`, or `2`; lower is kept first).
 */
function edgePriorityTier(edge, visible) {
    const
        sourceEphemeral = EPHEMERAL_KINDS.has(visible.get(edge.source)?.kind),
        targetEphemeral = EPHEMERAL_KINDS.has(visible.get(edge.target)?.kind);

    if (!sourceEphemeral && !targetEphemeral) {
        return 0
    }

    if (sourceEphemeral && targetEphemeral) {
        return 2
    }

    return MESSAGE_ROUTING_TYPES.has(edge.type) ? 2 : 1
}

/**
 * @summary Cuts the rows to the budget and writes them as columns.
 *
 * The shape and what each column means stand on {@link Neo.ai.services.memory-core.GraphService#readSceneGraph},
 * which reads the rows. The dictionaries are built from the kept rows only. When `edges` exceeds
 * `budget.maxEdges`, edges are partitioned into three priority tiers so structural edges survive ahead of
 * ephemeral message fan-out, ranking by endpoint degree only within the single tier that crosses
 * `budget.maxEdges`, then re-sorted lexicographically so output remains byte-deterministic.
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
        edges = [...links.values()];

    if (nodes.length > budget.maxNodes) {
        nodes = nodes
            .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || byId(a, b))
            .slice(0, budget.maxNodes)
            .sort(byId);

        const kept = new Set(nodes.map(node => node.id));

        edges = edges.filter(edge => kept.has(edge.source) && kept.has(edge.target))
    }

    if (edges.length > budget.maxEdges) {
        const
            tiers = [[], [], []],
            kept  = [];

        for (const edge of edges) {
            tiers[edgePriorityTier(edge, visible)].push(edge)
        }

        for (const tier of tiers) {
            const room = budget.maxEdges - kept.length;

            if (room <= 0) {
                break
            }

            if (tier.length <= room) {
                for (const edge of tier) {
                    kept.push(edge)
                }
            } else {
                const ranked = tier
                    .map(edge => ({
                        deg: (degree.get(edge.source) ?? 0) + (degree.get(edge.target) ?? 0),
                        edge
                    }))
                    .sort((a, b) => b.deg - a.deg || byEdgeKey(a.edge, b.edge))
                    .slice(0, room);

                for (const entry of ranked) {
                    kept.push(entry.edge)
                }

                break
            }
        }

        edges = kept
    }

    edges.sort(byEdgeKey);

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
