import {isCompositeMessageSentAtIndexSql} from '../../../graph/storage/SQLite.mjs';
import {TASK_STATES}                      from '../taskAssignmentContract.mjs';

/**
 * @module ai/services/memory-core/helpers/mailboxObservation
 * @summary Pure, SQLite-owned observer population for explicit A2A mailbox reads.
 *
 * The server supplies a transport-bound viewer, its already-resolved sharing policy and any
 * independently granted inbox targets. This module neither resolves identity nor decides policy.
 * Every scope is selected before the count and bounded page, and the detail lookup uses the same
 * eligibility CTE. Reads include retained archives and never stamp receipts or mutate Tasks.
 */

const
    COMPACT_OBSERVER_EDGE_TYPE_SQL = "'SENT_BY', 'SENT_TO', 'DELIVERED_TO'",
    COMPACT_SUBJECT_MAX_LENGTH     = 160,
    ISO_INSTANT_PATTERN            = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/,
    MAILBOX_RETRACTED_PLACEHOLDER  = '[retracted by sender]',
    MAX_MAILBOX_OBSERVATION_LIMIT  = 200,
    OBSERVER_EDGE_TYPE_SQL         = "'SENT_BY', 'SENT_TO', 'DELIVERED_TO', 'PART_OF_THREAD', 'REFERENCES_TICKET'",
    OBSERVER_LIST_PROJECTIONS      = new Set(['full', 'compact']),
    OBSERVER_SCOPES                = new Set(['all', 'involves-me', 'own']),
    SHARING_POLICIES               = new Set(['private', 'legacy', 'team']);

/**
 * @summary Builds a correlated `EXISTS` predicate over one message's outbound `Edges` of `type`.
 * @param {String} alias SQL alias for the `Edges` lookup.
 * @param {String} type Edge type literal (e.g. `'SENT_BY'`, `'PART_OF_THREAD'`, `'TAGGED_CONCEPT'`).
 * @param {String} targetPredicate SQL comparison applied to `${alias}.target` (e.g. `'= @threadId'`).
 * @param {Object} [options]
 * @param {String} [options.sourceExpression='n.id'] Correlated `MESSAGE` node id expression.
 * @param {Boolean} [options.indexBySource=false] Whether to pin `INDEXED BY idx_edges_source`.
 * @returns {String}
 */
export function sourceEdgeExistsSql(alias, type, targetPredicate, {sourceExpression = 'n.id', indexBySource = false} = {}) {
    const table = indexBySource ? `Edges ${alias} INDEXED BY idx_edges_source` : `Edges ${alias}`;

    return `EXISTS (SELECT 1 FROM ${table} WHERE ${alias}.source = ${sourceExpression} AND ${alias}.type = '${type}' AND ${alias}.target ${targetPredicate})`
}

/**
 * @summary Builds the SQL predicate matching legacy/zero-cohort broadcast routing edges with no `DELIVERED_TO` cohort.
 * @param {String} edgeAlias Outer `Edges` alias.
 * @param {String} sourceExpression Correlated `MESSAGE` node id expression.
 * @param {String} deliveryAlias Inner `DELIVERED_TO` `Edges` alias.
 * @param {Object} [options]
 * @param {Boolean} [options.indexDeliveryBySource=false] Whether to pin `INDEXED BY idx_edges_source` on the inner lookup.
 * @returns {String}
 */
export function legacyBroadcastPredicateSql(edgeAlias, sourceExpression, deliveryAlias, {indexDeliveryBySource = false} = {}) {
    const deliveryTable = indexDeliveryBySource
        ? `Edges ${deliveryAlias} INDEXED BY idx_edges_source`
        : `Edges ${deliveryAlias}`;

    return `${edgeAlias}.type = 'SENT_TO'
        AND ${edgeAlias}.target = 'AGENT:*'
        AND (
            json_extract(${edgeAlias}.data, '$.properties.broadcastCohort') = 'legacy-unknown'
            OR json_extract(${edgeAlias}.data, '$.properties.intendedRecipientCount') = 0
        )
        AND NOT EXISTS (
            SELECT 1 FROM ${deliveryTable}
            WHERE ${deliveryAlias}.source = ${sourceExpression} AND ${deliveryAlias}.type = 'DELIVERED_TO'
        )`
}

/**
 * @summary Builds the canonical ISO-instant `sentAt >= @since` SQL predicate.
 * @param {String} [nodeAlias='n'] `Nodes` table alias.
 * @param {String} [paramName='since'] Bound parameter name without `@`.
 * @returns {String}
 */
export function sincePredicateSql(nodeAlias = 'n', paramName = 'since') {
    return `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(${nodeAlias}.data, '$.properties.sentAt')) >= @${paramName}`
}

/**
 * @summary Appends AND-of-OR `TAGGED_CONCEPT` `EXISTS` predicates and their bound JSON parameters.
 * @param {String[][]} groups Concept spelling groups.
 * @param {Object} params Bound SQL parameter object to populate.
 * @param {String[]} predicates Destination SQL predicate array.
 * @param {Object} [options]
 * @param {String} [options.sourceExpression='n.id'] Correlated `MESSAGE` node id expression.
 * @param {String} [options.edgeAlias='tc'] `Edges` alias for each correlated `EXISTS`.
 * @param {String} [options.paramPrefix='conceptGroup'] Bound parameter prefix.
 * @param {Boolean} [options.indexBySource=false] Whether to pin `INDEXED BY idx_edges_source`.
 * @returns {void}
 */
export function appendTaggedConceptGroupPredicates(groups, params, predicates, {
    sourceExpression = 'n.id',
    edgeAlias        = 'tc',
    paramPrefix      = 'conceptGroup',
    indexBySource    = false
} = {}) {
    groups.forEach((group, index) => {
        const key = `${paramPrefix}${index}`;

        params[key] = JSON.stringify(group);
        predicates.push(sourceEdgeExistsSql(
            edgeAlias,
            'TAGGED_CONCEPT',
            `IN (SELECT value FROM json_each(@${key}))`,
            {sourceExpression, indexBySource}
        ))
    })
}

/**
 * @summary Builds the SQL `CASE` expression ranking message priority (`high` = 0, `normal`/absent = 1, `low` = 2).
 * @param {String} [nodeAlias='n'] `Nodes` table alias.
 * @returns {String}
 */
export function priorityRankSql(nodeAlias = 'n') {
    return `CASE COALESCE(json_extract(${nodeAlias}.data, '$.properties.priority'), 'normal') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END`
}

/**
 * @summary Builds the SQL predicate restricting `task.state` to a bound JSON array of allowed states.
 * @param {String} [nodeAlias='n'] `Nodes` table alias.
 * @param {String} [paramName='taskStates'] Bound parameter name without `@`.
 * @returns {String}
 */
export function taskStatesPredicateSql(nodeAlias = 'n', paramName = 'taskStates') {
    return `json_extract(${nodeAlias}.data, '$.properties.task.state') IN (SELECT value FROM json_each(@${paramName}))`
}

/**
 * @summary Builds the SQL predicate restricting `task.expiredAt` to instants at or after `@expiredSince`.
 * @param {String} [nodeAlias='n'] `Nodes` table alias.
 * @param {String} [paramName='expiredSince'] Bound parameter name without `@`.
 * @returns {String}
 */
export function expiredSincePredicateSql(nodeAlias = 'n', paramName = 'expiredSince') {
    return `datetime(json_extract(${nodeAlias}.data, '$.properties.task.expiredAt')) >= datetime(@${paramName})`
}

/**
 * @summary Validates and normalizes an optional ISO-8601 instant into canonical UTC millisecond form.
 * @param {*} since Optional ISO-8601 timestamp string.
 * @param {String} [surface='mailbox observation'] Caller name for refusal diagnostics.
 * @returns {String|undefined} Canonical UTC ISO-8601 string (`YYYY-MM-DDTHH:MM:SS.SSSZ`), or `undefined`.
 * @throws {TypeError} When `since` is present and not a valid ISO-8601 instant.
 */
export function resolveSinceInstant(since, surface = 'mailbox observation') {
    if (since === undefined) return undefined;

    if (typeof since !== 'string') {
        throw new TypeError(`${surface}: since must be an ISO-8601 instant, received ${JSON.stringify(since)}`)
    }

    const match = since.match(ISO_INSTANT_PATTERN);
    if (!match) {
        throw new TypeError(`${surface}: since must be an ISO-8601 instant, received ${JSON.stringify(since)}`)
    }

    const
        year         = Number(match[1]),
        month        = Number(match[2]),
        day          = Number(match[3]),
        hour         = Number(match[4]),
        minute       = Number(match[5]),
        second       = Number(match[6]),
        offsetHour   = match[9] === undefined ? 0 : Number(match[9]),
        offsetMinute = match[10] === undefined ? 0 : Number(match[10]),
        maxDay       = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0,
        epochMs      = Date.parse(since);

    if (month < 1 || month > 12 || day < 1 || day > maxDay ||
        hour > 23 || minute > 59 || second > 59 ||
        offsetHour > 23 || offsetMinute > 59 || !Number.isFinite(epochMs)) {
        throw new TypeError(`${surface}: since must be an ISO-8601 instant, received ${JSON.stringify(since)}`)
    }

    return new Date(epochMs).toISOString()
}

/**
 * @summary Projects a mailbox row summary into the canonical 9-field compact row with a 160-char subject cap.
 * @param {Object} summary Mailbox row summary.
 * @returns {Object} Nine-field compact mailbox row.
 */
export function projectCompactMailboxRow(summary) {
    const
        rawSubject = typeof summary.subject === 'string' ? summary.subject : '',
        subject    = rawSubject.length > COMPACT_SUBJECT_MAX_LENGTH
            ? `${rawSubject.slice(0, COMPACT_SUBJECT_MAX_LENGTH - 1)}…`
            : rawSubject;

    return {
        messageId     : summary.messageId,
        from          : summary.from,
        to            : summary.to,
        sentAt        : summary.sentAt,
        readAt        : summary.readAt,
        wakeSuppressed: Boolean(summary.wakeSuppressed),
        priority      : summary.priority,
        taskState     : summary.task?.state ?? null,
        subject
    }
}

/**
 * @summary Validates the public observer selector without resolving the caller or deployment policy.
 * @param {Object} [observer={}] Explicit observer request.
 * @returns {{scope: 'all'|'involves-me'|'own', memorySharing?: 'private'|'legacy'|'team'}}
 * @throws {TypeError} When a scope, policy or extra field is not part of this request contract.
 */
export function normalizeMailboxObserver(observer) {
    if (!observer || typeof observer !== 'object' || Array.isArray(observer)) {
        throw new TypeError('mailbox observer must be an object')
    }

    const unknown = Object.keys(observer).filter(key => !['scope', 'memorySharing'].includes(key));

    if (unknown.length) {
        throw new TypeError(`mailbox observer has unsupported field(s): ${unknown.sort().join(', ')}`)
    }

    const {scope} = observer;

    if (typeof scope !== 'string' || !OBSERVER_SCOPES.has(scope)) {
        throw new TypeError("mailbox observer scope must be 'own', 'involves-me' or 'all'")
    }

    const result = {scope};

    if (observer.memorySharing !== undefined) {
        if (!SHARING_POLICIES.has(observer.memorySharing)) {
            throw new TypeError("mailbox observer memorySharing must be 'private', 'legacy' or 'team'")
        }

        result.memorySharing = observer.memorySharing
    }

    return result
}

/**
 * @summary Reads only the source edges needed by the observer projection, through the source index.
 * @param {Object} sqlite SQLite handle.
 * @param {String} messageId MESSAGE node id.
 * @param {Boolean} [compact=false] Whether only routing/receipt edges are required.
 * @returns {Object[]}
 * @private
 */
function sourceObservationEdges(sqlite, messageId, compact = false) {
    return sqlite.prepare(`
        SELECT target, type, data FROM Edges
        WHERE source = ? AND type IN (${compact ? COMPACT_OBSERVER_EDGE_TYPE_SQL : OBSERVER_EDGE_TYPE_SQL})
        ORDER BY id
    `).all(messageId)
}

/**
 * @summary Validates an identity-variant list supplied by the authenticated server boundary.
 * @param {*} values Candidate storage identities.
 * @param {String} name Input label for the refusal.
 * @param {Boolean} [required=false] Whether at least one value is required.
 * @returns {String[]} A deduplicated array, preserving the caller's canonical variant order.
 * @private
 */
function stringVariants(values, name, required = false) {
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value)) {
        throw new TypeError(`mailbox observation ${name} must be an array of non-empty strings`)
    }

    const result = [...new Set(values)];

    if (required && !result.length) {
        throw new TypeError(`mailbox observation ${name} must contain at least one identity variant`)
    }

    return result
}

/**
 * @summary Binds a JSON identity array once for SQLite's indexed route predicates.
 * @param {Object} params Bound parameter object.
 * @param {String} key SQL parameter name without its `@` prefix.
 * @param {String[]} values Identity variants.
 * @returns {String} SQL membership expression.
 * @private
 */
function jsonMembership(params, key, values) {
    params[key] = JSON.stringify(values);
    return `IN (SELECT value FROM json_each(@${key}))`
}

/**
 * @summary Checks whether the SQLite handle exposes the composite newest-first `MESSAGE:%` partial index.
 * @param {Object} sqlite SQLite handle.
 * @returns {Boolean}
 * @private
 */
function hasCompositeMessageSentAtIndex(sqlite) {
    const row = sqlite.prepare(`
        SELECT sql FROM sqlite_master
        WHERE type = 'index' AND name = ?
        LIMIT 1
    `).get('idx_nodes_message_sent_at');

    return isCompositeMessageSentAtIndexSql(row?.sql)
}

/**
 * @summary Builds the one server-owned message population before count, page or detail selection.
 * Unfiltered `scope: 'all', policy: 'team'` newest-first list reads ride `idx_nodes_message_sent_at`
 * directly when present so `COUNT(*)` is a covering-index scan and pagination avoids a temp B-tree.
 * @param {Object} options Observer and filter inputs.
 * @param {String[]} options.viewerVariants Transport-stamped viewer spellings.
 * @param {String[]} options.grantedInboxVariants Independently admitted inbox target spellings.
 * @param {'all'|'involves-me'|'own'} options.scope Observer scope.
 * @param {'private'|'legacy'|'team'} options.policy Already-resolved deployment content policy.
 * @param {String[]} options.fromVariants Optional sender filter spellings.
 * @param {String} [options.threadId] Optional thread filter.
 * @param {String[][]} options.taggedConceptGroups Optional AND-of-OR concept filter groups.
 * @param {String[]} [options.taskStates] Optional pre-page Task-state filter.
 * @param {String} [options.taskOrder] Optional Task order.
 * @param {String} [options.expiredSince] Optional expiry window start; orders newest expiry first.
 * @param {Boolean} [options.useMessageSentAtIndex=false] Whether list count/page may ride `idx_nodes_message_sent_at`.
 * @returns {{cte: String, params: Object, orderBy: String, countSql: String, pageSql: String}}
 * @private
 */
function buildObservationQuery({
    viewerVariants,
    grantedInboxVariants,
    scope,
    policy,
    fromVariants,
    threadId,
    taggedConceptGroups,
    taskStates,
    taskOrder,
    expiredSince,
    since,
    directOnly = false,
    useMessageSentAtIndex = false
}) {
    const params = {};

    if (useMessageSentAtIndex) {
        return {
            cte     : '',
            params,
            orderBy : 'sentAt DESC, messageId DESC',
            countSql: `SELECT COUNT(*) AS count FROM Nodes n INDEXED BY idx_nodes_message_sent_at WHERE n.id LIKE 'MESSAGE:%'`,
            pageSql : `SELECT n.id AS messageId, n.data FROM Nodes n INDEXED BY idx_nodes_message_sent_at WHERE n.id LIKE 'MESSAGE:%' ORDER BY json_extract(n.data, '$.properties.sentAt') DESC, n.id DESC LIMIT @limit OFFSET @offset`
        }
    }

    const
        viewer   = scope === 'all' && policy === 'team' && !directOnly
            ? null
            : jsonMembership(params, 'viewerVariants', viewerVariants),
        inbox = scope === 'all' && policy !== 'team'
            ? jsonMembership(params, 'inboxVariants', [...new Set([...viewerVariants, ...grantedInboxVariants])])
            : null,
        senderFilter = fromVariants.length
            ? jsonMembership(params, 'fromVariants', fromVariants)
            : null,
        routed = (edgeType, variants, alias) => sourceEdgeExistsSql(alias, edgeType, variants),
        senderIsViewer = viewer && routed('SENT_BY', viewer, 'observer_sender'),
        sentToViewer = viewer && routed('SENT_TO', viewer, 'observer_sent_to'),
        deliveredToViewer = viewer && routed('DELIVERED_TO', viewer, 'observer_delivered_to'),
        sentToInbox = inbox && routed('SENT_TO', inbox, 'observer_inbox_sent_to'),
        deliveredToInbox = inbox && routed('DELIVERED_TO', inbox, 'observer_inbox_delivered_to'),
        // a candidate's own edges: the constant `AGENT:*` target would plan a walk of every broadcast
        legacyBroadcast = `EXISTS (
            SELECT 1 FROM Edges observer_legacy INDEXED BY idx_edges_source
            WHERE observer_legacy.source = n.id
              AND ${legacyBroadcastPredicateSql('observer_legacy', 'n.id', 'observer_delivery')}
        )`,
        scopePredicate = scope === 'all' && policy === 'team'
            ? '1 = 1'
            : scope === 'own'
                ? `(${sentToViewer} OR ${deliveredToViewer} OR ${legacyBroadcast})`
                : scope === 'involves-me'
                    ? `(${senderIsViewer} OR ${sentToViewer} OR ${deliveredToViewer})`
                    : `(${senderIsViewer} OR ${sentToInbox ?? '0'} OR ${deliveredToInbox ?? '0'} OR ${legacyBroadcast})`,
        eligibility = [scopePredicate];

    if (directOnly) {
        eligibility.push(sentToViewer);
        eligibility.push(`NOT ${sourceEdgeExistsSql('observer_broadcast', 'SENT_TO', "= 'AGENT:*'", {indexBySource: true})}`)
    }

    if (since !== undefined) {
        params.since = since;
        eligibility.push(sincePredicateSql('n'))
    }

    if (senderFilter) {
        eligibility.push(routed('SENT_BY', senderFilter, 'observer_from_filter'))
    }

    if (threadId !== undefined) {
        params.threadId = threadId;
        eligibility.push(sourceEdgeExistsSql('observer_thread', 'PART_OF_THREAD', '= @threadId'))
    }

    appendTaggedConceptGroupPredicates(taggedConceptGroups, params, eligibility, {
        edgeAlias  : 'observer_tag',
        paramPrefix: 'taggedConceptGroup'
    });

    if (taskStates !== undefined) {
        params.taskStates = JSON.stringify(taskStates);
        eligibility.push(taskStatesPredicateSql('n'))
    }

    if (expiredSince !== undefined) {
        params.expiredSince = expiredSince;
        eligibility.push(expiredSincePredicateSql('n'))
    }

    const candidateBranches = [];
    const candidateRoute    = (edgeType, variants) => {
        if (!variants) return;
        candidateBranches.push(`SELECT source AS messageId FROM Edges WHERE type = '${edgeType}' AND target ${variants}`)
    };

    if (directOnly) {
        candidateRoute('SENT_TO', viewer)
    } else if (!(scope === 'all' && policy === 'team')) {
        if (scope === 'own') {
            candidateRoute('SENT_TO', viewer);
            candidateRoute('DELIVERED_TO', viewer)
        } else if (scope === 'involves-me') {
            candidateRoute('SENT_BY', viewer);
            candidateRoute('SENT_TO', viewer);
            candidateRoute('DELIVERED_TO', viewer)
        } else {
            candidateRoute('SENT_BY', viewer);
            candidateRoute('SENT_TO', inbox);
            candidateRoute('DELIVERED_TO', inbox)
        }
        if (scope !== 'involves-me') {
            candidateBranches.push(`SELECT observer_legacy.source AS messageId FROM Edges observer_legacy
                WHERE ${legacyBroadcastPredicateSql('observer_legacy', 'observer_legacy.source', 'observer_delivery')}`)
        }
    }

    const candidateCte = candidateBranches.length
            ? `candidate_ids AS MATERIALIZED (${candidateBranches.join('\nUNION\n')}), `
            : '',
        eligibleFrom = candidateBranches.length
            ? 'FROM candidate_ids candidate CROSS JOIN Nodes n ON n.id = candidate.messageId'
            : 'FROM Nodes n',
        cte = `WITH ${candidateCte}eligible AS (
        SELECT DISTINCT n.id AS messageId
        ${eligibleFrom}
        WHERE json_extract(n.data, '$.label') = 'MESSAGE'
          AND ${eligibility.join('\n          AND ')}
    ), filtered AS (
        SELECT eligible.messageId, n.data,
               ${priorityRankSql('n')} AS priorityRank,
               json_extract(n.data, '$.properties.sentAt') AS sentAt,
               json_extract(n.data, '$.properties.task.expiredAt') AS expiredAt
        FROM eligible JOIN Nodes n ON n.id = eligible.messageId
    )`;

    const orderBy = expiredSince !== undefined
        ? 'expiredAt DESC, messageId DESC'
        : taskOrder === 'priority-age'
            ? 'priorityRank ASC, sentAt ASC, messageId ASC'
            : 'sentAt DESC, messageId DESC';

    return {
        cte,
        params,
        orderBy,
        countSql: `${cte} SELECT COUNT(*) AS count FROM filtered`,
        pageSql : `${cte} SELECT messageId, data FROM filtered ORDER BY ${orderBy} LIMIT @limit OFFSET @offset`
    }
}

/**
 * @summary Parses one graph record's JSON data without treating malformed storage as an empty record.
 * @param {*} value SQLite `data` column.
 * @param {String} label Row kind for the error.
 * @returns {Object}
 * @private
 */
function parseRecord(value, label) {
    let record;

    try {
        record = typeof value === 'string' ? JSON.parse(value) : value
    } catch {
        throw new Error(`mailbox observation ${label} row contains invalid JSON`)
    }

    if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error(`mailbox observation ${label} row is not an object`)
    }

    return record
}

/**
 * @summary Projects one admitted MESSAGE into the bounded observer row or detail shape.
 * @param {Object} row SQLite node row.
 * @param {Object[]} edges Its source edges.
 * @param {String[]} viewerVariants Viewer identity variants for broadcast receipts.
 * @param {Boolean} [includeBody=false] Whether this is the explicitly admitted detail result.
 * @returns {Object}
 * @private
 */
function projectMessage(row, edges, viewerVariants, includeBody = false) {
    const node = parseRecord(row.data, 'MESSAGE');

    if (node.label !== 'MESSAGE') {
        throw new Error('mailbox observation result is not a MESSAGE node')
    }

    const properties = node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)
            ? node.properties
            : {},
        sentByEdge = edges.find(edge => edge.type === 'SENT_BY'),
        sentToEdge = edges.find(edge => edge.type === 'SENT_TO'),
        deliveryEdges = edges.filter(edge => edge.type === 'DELIVERED_TO'),
        viewerDelivery = deliveryEdges.find(edge => viewerVariants.includes(edge.target)),
        to = sentToEdge?.target ?? viewerDelivery?.target ?? null,
        retracted = Boolean(properties.retracted),
        relatedTickets = new Set(Array.isArray(properties.relatedTickets) ? properties.relatedTickets.filter(value => typeof value === 'string' && value) : []);

    for (const edge of edges) {
        if (edge.type !== 'REFERENCES_TICKET') continue;

        const data      = parseRecord(edge.data, 'REFERENCES_TICKET edge'),
            externalRef = data.properties?.externalRef,
            ticket      = typeof externalRef === 'string' && externalRef ? externalRef : edge.target;

        typeof ticket === 'string' && ticket && relatedTickets.add(ticket)
    }

    const receipt = viewerDelivery ? parseRecord(viewerDelivery.data, 'DELIVERED_TO edge').properties ?? {} : null,
        readAt    = receipt
            ? receipt.readAt ?? null
            : to === 'AGENT:*' && deliveryEdges.length > 0
                ? null
                : properties.readAt ?? null,
        archivedAt = receipt
            ? receipt.archivedAt ?? null
            : to === 'AGENT:*' && deliveryEdges.length > 0
                ? null
                : properties.archivedAt ?? null,
        task = properties.task && typeof properties.task === 'object' && !Array.isArray(properties.task)
            ? {state: typeof properties.task.state === 'string' ? properties.task.state : null}
            : null,
        subject = retracted ? MAILBOX_RETRACTED_PLACEHOLDER : properties.subject ?? null,
        result = {
            messageId     : row.messageId,
            subject,
            from          : sentByEdge?.target ?? null,
            to,
            priority      : properties.priority ?? null,
            task,
            sentAt        : properties.sentAt ?? null,
            createdAt     : properties.createdAt ?? properties.sentAt ?? null,
            readAt,
            archivedAt,
            partOfThread  : edges.find(edge => edge.type === 'PART_OF_THREAD')?.target ?? null,
            relatedTickets: [...relatedTickets].sort(),
            retracted,
            wakeSuppressed: Boolean(properties.wakeSuppressed)
        };

    if (!retracted) {
        if (!includeBody && (properties.publication !== undefined || properties.requestPublish !== undefined || properties.revision !== undefined)) {
            result.publication = {
                state         : properties.publication?.state ?? null,
                revisionNumber: properties.publication?.currentRevisionNumber ?? properties.publication?.revisionNumber ?? properties.revision?.revisionNumber ?? 1,
                revisionDigest: properties.publication?.currentRevisionDigest ?? properties.publication?.revisionDigest ?? properties.revision?.revisionDigest ?? null
            }
        } else if (includeBody) {
            if (properties.requestPublish !== undefined)         result.requestPublish         = properties.requestPublish;
            if (properties.revision !== undefined)               result.revision               = properties.revision;
            if (properties.revisions !== undefined)              result.revisions              = properties.revisions;
            if (properties.publication !== undefined)            result.publication            = properties.publication;
            if (properties.revisionDigest !== undefined)         result.revisionDigest         = properties.revisionDigest;
            if (properties.attestedRevisionDigest !== undefined) result.attestedRevisionDigest = properties.attestedRevisionDigest
        }
    }

    if (includeBody) {
        result.body = retracted ? MAILBOX_RETRACTED_PLACEHOLDER : properties.bodyText ?? null
    }

    return result
}

/**
 * @summary Projects one admitted MESSAGE into the 9-field compact observer row.
 * @param {Object} row SQLite node row.
 * @param {Object[]} edges Routing and delivery source edges.
 * @param {String[]} viewerVariants Viewer identity variants for broadcast receipts.
 * @returns {Object}
 * @private
 */
function projectCompactObserverMessage(row, edges, viewerVariants) {
    const node = parseRecord(row.data, 'MESSAGE');

    if (node.label !== 'MESSAGE') {
        throw new Error('mailbox observation result is not a MESSAGE node')
    }

    const properties = node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)
            ? node.properties
            : {},
        sentByEdge     = edges.find(edge => edge.type === 'SENT_BY'),
        sentToEdge     = edges.find(edge => edge.type === 'SENT_TO'),
        deliveryEdges  = edges.filter(edge => edge.type === 'DELIVERED_TO'),
        viewerDelivery = deliveryEdges.find(edge => viewerVariants.includes(edge.target)),
        to             = sentToEdge?.target ?? viewerDelivery?.target ?? null,
        retracted      = Boolean(properties.retracted),
        receipt        = viewerDelivery ? parseRecord(viewerDelivery.data, 'DELIVERED_TO edge').properties ?? {} : null,
        readAt         = receipt
            ? receipt.readAt ?? null
            : to === 'AGENT:*' && deliveryEdges.length > 0
                ? null
                : properties.readAt ?? null,
        task = properties.task && typeof properties.task === 'object' && !Array.isArray(properties.task)
            ? {state: typeof properties.task.state === 'string' ? properties.task.state : null}
            : null;

    return projectCompactMailboxRow({
        messageId     : row.messageId,
        from          : sentByEdge?.target ?? null,
        to,
        sentAt        : properties.sentAt ?? null,
        readAt,
        wakeSuppressed: Boolean(properties.wakeSuppressed),
        priority      : properties.priority ?? null,
        task,
        subject       : retracted ? MAILBOX_RETRACTED_PLACEHOLDER : properties.subject ?? null
    })
}

/**
 * @summary Reads one policy-bounded A2A observer population from SQLite without repair, receipt stamping or writes.
 * The count and page share one transaction and one eligibility CTE; a detail id must pass the exact same filter.
 * @param {Object} options
 * @param {Object} options.sqlite better-sqlite3-compatible SQLite handle.
 * @param {String[]} options.viewerVariants Transport-bound viewer identity storage spellings.
 * @param {String[]} [options.grantedInboxVariants=[]] Independently admitted inbox target spellings.
 * @param {'all'|'involves-me'|'own'} options.scope Validated observer scope.
 * @param {'private'|'legacy'|'team'} options.policy Effective, server-resolved sharing policy.
 * @param {Number} [options.limit=50] Positive page size, at most 200.
 * @param {Number} [options.offset=0] Non-negative continuation offset.
 * @param {String[]} [options.taskStates] Task-state filter, before count and pagination.
 * @param {'priority-age'} [options.taskOrder] Task ordering, valid only with `taskStates`.
 * @param {String} [options.expiredSince] ISO instant: only Tasks whose `task.expiredAt` is at or after it,
 *     newest expiry first. Requires `taskStates`; the list envelope carries it back.
 * @param {String} [options.since] ISO instant: only messages whose `sentAt` is at or after it.
 * @param {Boolean} [options.directOnly] When true, keep only messages whose `to` matches the stamped viewer.
 * @param {'full'|'compact'} [options.projection='full'] List row projection (`'full'` or 9-field `'compact'`).
 * @param {String[]} [options.fromVariants=[]] Optional server-normalized sender filter.
 * @param {String} [options.threadId] Optional thread filter.
 * @param {String[][]} [options.taggedConceptGroups=[]] AND-of-OR tag filters.
 * @param {String} [options.messageId] When present, return the admitted detail or `null`.
 * @returns {Object} A bounded list envelope or one detail row / `null`.
 * @throws {TypeError|Error} Invalid input, unavailable storage or a failed query; never a false-zero.
 */
export function readMailboxObservation({
    sqlite,
    viewerVariants,
    grantedInboxVariants = [],
    scope,
    policy,
    limit = 50,
    offset = 0,
    taskStates,
    taskOrder,
    expiredSince,
    since,
    directOnly,
    projection = 'full',
    fromVariants = [],
    threadId,
    taggedConceptGroups = [],
    messageId
} = {}) {
    if (!sqlite || typeof sqlite.prepare !== 'function' || typeof sqlite.transaction !== 'function') {
        throw new Error('mailbox observation SQLite storage is unavailable')
    }
    if (!OBSERVER_SCOPES.has(scope)) {
        throw new TypeError("mailbox observation scope must be 'own', 'involves-me' or 'all'")
    }
    if (!SHARING_POLICIES.has(policy)) {
        throw new TypeError("mailbox observation requires an effective 'private', 'legacy' or 'team' policy")
    }
    viewerVariants = stringVariants(viewerVariants, 'viewerVariants', true);
    grantedInboxVariants = stringVariants(grantedInboxVariants, 'grantedInboxVariants');
    fromVariants = stringVariants(fromVariants, 'fromVariants');

    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MAILBOX_OBSERVATION_LIMIT) {
        throw new TypeError(`mailbox observation limit must be an integer from 1 to ${MAX_MAILBOX_OBSERVATION_LIMIT}`)
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new TypeError('mailbox observation offset must be a non-negative safe integer')
    }
    if (threadId !== undefined && (typeof threadId !== 'string' || !threadId)) {
        throw new TypeError('mailbox observation threadId must be a non-empty string')
    }
    if (!Array.isArray(taggedConceptGroups) || taggedConceptGroups.some(group => !Array.isArray(group) || !group.length || group.some(tag => typeof tag !== 'string' || !tag))) {
        throw new TypeError('mailbox observation taggedConceptGroups must be non-empty string groups')
    }
    if (taskStates !== undefined && (!Array.isArray(taskStates) || !taskStates.length || taskStates.some(state => !TASK_STATES.includes(state)))) {
        throw new TypeError(`mailbox observation taskStates must be a non-empty list of ${TASK_STATES.join(', ')}`)
    }
    if (taskOrder !== undefined && (taskOrder !== 'priority-age' || taskStates === undefined)) {
        throw new TypeError("mailbox observation taskOrder must be 'priority-age' and requires taskStates")
    }
    if (expiredSince !== undefined && (typeof expiredSince !== 'string' || Number.isNaN(Date.parse(expiredSince)) || taskStates === undefined)) {
        throw new TypeError('mailbox observation expiredSince must be an ISO instant and requires taskStates')
    }
    const normalizedSince = resolveSinceInstant(since, 'mailbox observation');
    if (directOnly !== undefined && typeof directOnly !== 'boolean') {
        throw new TypeError('mailbox observation directOnly must be a boolean')
    }
    if (!OBSERVER_LIST_PROJECTIONS.has(projection)) {
        throw new TypeError("mailbox observation projection must be 'full' or 'compact'")
    }
    if (messageId !== undefined && (typeof messageId !== 'string' || !messageId)) {
        throw new TypeError('mailbox observation messageId must be a non-empty string')
    }
    if (messageId !== undefined && projection !== 'full') {
        throw new TypeError('mailbox observation detail lookup does not accept compact projection')
    }

    const
        effectiveDirectOnly     = directOnly === true,
        compactList             = projection === 'compact',
        isUnfilteredTeamAllList = messageId === undefined
            && scope === 'all'
            && policy === 'team'
            && !fromVariants.length
            && threadId === undefined
            && !taggedConceptGroups.length
            && taskStates === undefined
            && taskOrder === undefined
            && normalizedSince === undefined
            && !effectiveDirectOnly;

    return sqlite.transaction(() => {
        if (messageId !== undefined) {
            const {cte, params} = buildObservationQuery({
                    viewerVariants,
                    grantedInboxVariants,
                    scope,
                    policy,
                    fromVariants,
                    threadId,
                    taggedConceptGroups,
                    taskStates,
                    taskOrder,
                    expiredSince,
                    since     : normalizedSince,
                    directOnly: effectiveDirectOnly
                }),
                row = sqlite.prepare(`${cte} SELECT messageId, data FROM filtered WHERE messageId = @messageId LIMIT 1`)
                    .get({...params, messageId});

            if (!row) return null;

            const edges = sourceObservationEdges(sqlite, row.messageId);

            return projectMessage(row, edges, viewerVariants, true)
        }

        const {countSql, pageSql, params} = buildObservationQuery({
                viewerVariants,
                grantedInboxVariants,
                scope,
                policy,
                fromVariants,
                threadId,
                taggedConceptGroups,
                taskStates,
                taskOrder,
                expiredSince,
                since                : normalizedSince,
                directOnly           : effectiveDirectOnly,
                useMessageSentAtIndex: isUnfilteredTeamAllList && hasCompositeMessageSentAtIndex(sqlite)
            }),
            totalCount = sqlite.prepare(countSql).get(params).count,
            pageRows   = sqlite.prepare(pageSql).all({...params, limit, offset}),
            messages = pageRows.map(row => {
                const edges = sourceObservationEdges(sqlite, row.messageId, compactList);

                return compactList
                    ? projectCompactObserverMessage(row, edges, viewerVariants)
                    : projectMessage(row, edges, viewerVariants)
            }),
            truncated = offset + pageRows.length < totalCount;

        return {
            messages,
            totalCount,
            truncated,
            nextOffset: truncated ? offset + pageRows.length : null,
            limit,
            offset,
            ...(expiredSince === undefined ? {} : {expiredSince})
        }
    })()
}
