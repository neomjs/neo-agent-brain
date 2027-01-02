import {normalizeAgentIdentityNodeId} from '../../../graph/normalizeAgentIdentityNodeId.mjs';
import {normalizeConceptKey}          from '../../graph/conceptSpineCanonicalization.mjs';

/**
 * @module ai/services/memory-core/helpers/mailboxReadStateClassifier
 * @summary Shared mailbox identity comparison and pure carrier-aware read-state classification.
 *
 * Direct messages persist `readAt` on the `MESSAGE` node, while receipt-backed broadcasts
 * persist it on the recipient's `DELIVERED_TO` edge. This helper accepts already-read raw graph
 * rows and returns the stable observation envelope shared by the explicit-path CLI and the live
 * Memory Core diagnostic. It performs no I/O, repair, configuration lookup, or mutation.
 *
 * The exported identity normalizer also feeds `MailboxService`'s production authorization,
 * visibility, retraction, and Task-transition comparisons. It is therefore not a diagnostic-only
 * primitive: changing its equivalence rules changes both the observation path and mailbox authority.
 */

/**
 * @summary The principal classes an AgentIdentity node may carry in `properties.accountType`. Anything
 * outside this set — including an absent field — resolves to `'unclassified'`, never inferred.
 * `'human'` is the operator-steering class: its messages default to durable-quiet delivery.
 * @type {Set<String>}
 */
export const KNOWN_PRINCIPAL_CLASSES = new Set(['agent', 'human', 'system']);

/**
 * @summary Outcomes of a narrow receipt write. Three distinct states hid behind one boolean, and the caller
 * described all of them with the no-storage warning — which asserts an in-memory application that
 * only the first of them performs.
 * @type {Readonly<{noStorage: String, written: String, alreadySet: String, missingRow: String}>}
 */
export const RECEIPT_WRITE = Object.freeze({
    /** No storage backing. Cache WAS mutated; the state is real until restart. */
    noStorage : 'no-storage',
    /** The row was updated durably. */
    written   : 'written',
    /** Write-once field already carried a value. Cache untouched, and that is correct. */
    alreadySet: 'already-set',
    /** The statement matched no row: authorized cached record, gone from storage. Cache untouched. */
    missingRow: 'missing-row'
});

/**
 * @summary Tag allow-list for mailbox-only wake suppression outside peer-addressed messages.
 * @type {Set<String>}
 */
export const WAKE_SUPPRESSION_ALLOWED_TAGS = new Set(['sunset-protocol-handover', 'requestPublish', 'request-publish']);

/**
 * @summary Actionable lifecycle subject patterns that disallow wake suppression on non-allowlisted messages.
 * @type {RegExp[]}
 */
export const WAKE_SUPPRESSION_ACTIONABLE_SUBJECTS = [
    /^\[re-review/i, /^\[review/i, /^\[review-response/i,
    /\bre-?review\b/i, /\breview-?request\b/i,
    /\bREQUEST_CHANGES\b/i, /\bCHANGES_REQUESTED\b/i, /\blane-override\b/i
];

/**
 * @summary Returns true when `value` is a non-null, non-array object.
 * @param {*} value Candidate value.
 * @returns {Boolean}
 */
export function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * @summary Returns true when `value` is a non-empty, non-whitespace string.
 * @param {*} value Candidate value.
 * @returns {Boolean}
 */
export function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @summary Builds a comma-separated SQLite `?` placeholder list of length `count`.
 * @param {Number} count Number of bound positional parameters.
 * @returns {String}
 */
export function sqlPlaceholders(count) {
    return Array(count).fill('?').join(', ');
}

/**
 * @summary Reads a top-level field from either a Neo record or a plain graph object.
 * @param {Object|null|undefined} record Graph node or edge record.
 * @param {String} field Field name.
 * @returns {*}
 */
export function getRecordField(record, field) {
    return record?.isRecord ? record.get(field) : record?.[field];
}

/**
 * @summary Reads the `properties` bag from a Neo record or plain graph object, defaulting to `{}`.
 * @param {Object|null|undefined} record Graph node or edge record.
 * @returns {Object}
 */
export function getRecordProperties(record) {
    return getRecordField(record, 'properties') || {};
}

/**
 * @summary Writes the `properties` bag onto a Neo record or plain graph object.
 * @param {Object|null|undefined} record Graph node or edge record.
 * @param {Object} properties Replacement or mutated properties bag.
 * @returns {void}
 */
export function setRecordProperties(record, properties) {
    if (record?.isRecord) {
        record.set({properties});
    } else if (record) {
        record.properties = properties;
    }
}

/**
 * @summary Resolves an identity's server-stamped principal class from its graph node — the
 * write-time authority for the `senderPrincipalClass` stamp, the operator-steering delivery-class
 * derivation and the recipient arm of the wake guard. Reads `properties.accountType` off the
 * AgentIdentity node, from storage if need be, so a fresh process sees peer-seeded identities;
 * an unknown or absent class resolves to `'unclassified'` — the class is never caller-supplied and
 * never inferred from message content, so it cannot be forged through the compose path.
 * @param {Object} db The graph database (GraphService.requireDb result).
 * @param {String} identityId Canonical `@`-form identity node id.
 * @returns {String} One of `'agent' | 'human' | 'system' | 'unclassified'`.
 */
export function resolvePrincipalClass(db, identityId) {
    const accountType = db.getNode(identityId)?.properties?.accountType;

    return KNOWN_PRINCIPAL_CLASSES.has(accountType) ? accountType : 'unclassified';
}

/**
 * @summary Whether an identity is the Fleet's registered human operator: an AgentIdentity node of a human account
 * that is not external and not marked `operator: false`. Read from the graph, never from caller input.
 * @param {Object} db The graph database (GraphService.requireDb result).
 * @param {String} identityId Canonical `@`-form identity node id.
 * @returns {Boolean}
 */
export function isHumanOperatorIdentity(db, identityId) {
    const
        node       = db.getNode(identityId),
        properties = getRecordProperties(node);

    return !!node && getRecordField(node, 'label') === 'AgentIdentity' && properties.accountType === 'human' &&
        properties.trustTier !== 'external' && properties.operator !== false;
}

/**
 * @summary Enforces that an optional or required flag argument is strictly a boolean.
 * @param {*} value Argument value.
 * @param {String} tool Tool name used in the error message.
 * @param {String} name Flag name used in the error message.
 * @throws {TypeError}
 */
export function assertBooleanArg(value, tool, name) {
    if (typeof value !== 'boolean') {
        throw new TypeError(`${tool} ${name} must be a boolean.`);
    }
}

/**
 * @summary Enforces mutual exclusivity of `includeUnseen` and `includeUnseenBroadcasts` on `mark_read`.
 * @param {Boolean} includeUnseen
 * @param {Boolean} includeUnseenBroadcasts
 * @throws {TypeError}
 */
export function assertExclusiveUnseenFlags(includeUnseen, includeUnseenBroadcasts) {
    if (includeUnseen === true && includeUnseenBroadcasts === true) {
        throw new TypeError('mark_read accepts includeUnseen or includeUnseenBroadcasts, not both: includeUnseen sweeps unseen direct messages while includeUnseenBroadcasts withholds them.');
    }
}

/**
 * @summary Reads a receipt timestamp (`readAt` or `archivedAt`) from a per-recipient `DELIVERED_TO`
 * edge for broadcasts or from the `MESSAGE` node itself for direct DMs.
 * @param {Object} messageNode MESSAGE node record.
 * @param {Object|null} deliveryEdge Per-recipient DELIVERED_TO edge, or null for direct DMs.
 * @param {String} field Receipt property name (`'readAt'` or `'archivedAt'`).
 * @returns {String|null}
 */
export function getReceiptProperty(messageNode, deliveryEdge, field) {
    return (deliveryEdge ? getRecordProperties(deliveryEdge) : messageNode?.properties)?.[field] || null;
}

/**
 * @summary Storage-truth read of the graph-owned mutable state on one per-recipient broadcast
 * `DELIVERED_TO` edge: `readAt` (written by `markRead`) and `archivedAt` (receiver-side archive).
 * The WAL replay's edge payload carries `readAt: null` forever — send-time truth — so a FULL
 * projection re-linking an EXISTING delivery edge must let the committed per-recipient state win.
 * Returns `{}` for a missing edge, so a genuinely-recreated delivery honestly starts unread.
 * @param {Object|null|undefined} sqlite Graph SQLite handle (`db.storage.db`).
 * @param {String} messageId Message graph node id.
 * @param {Array<*>} variants Equivalent recipient identity storage spellings.
 * @param {Object} [options]
 * @param {Boolean} [options.includeNull=false] Include explicit nulls when a stored row exists.
 * @returns {Object} `{readAt?, archivedAt?}` — committed non-null fields by default; explicit
 *   nulls when `includeNull` is enabled and a stored row exists.
 */
export function readStorageDeliveryMutableState(sqlite, messageId, variants, {includeNull = false} = {}) {
    if (!sqlite || !Array.isArray(variants) || variants.length === 0) return {};

    const rows = sqlite
        .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt, json_extract(data, '$.properties.archivedAt') AS archivedAt FROM Edges WHERE source = ? AND target IN (${sqlPlaceholders(variants.length)}) AND type = 'DELIVERED_TO' ORDER BY id`)
        .all(messageId, ...variants);
    if (!rows.length) return {};

    const state = {};
    for (const row of rows) {
        if (state.readAt == null && row.readAt != null)         state.readAt     = row.readAt;
        if (state.archivedAt == null && row.archivedAt != null) state.archivedAt = row.archivedAt;
    }

    if (includeNull) {
        state.readAt     ??= null;
        state.archivedAt ??= null;
    }

    return state;
}

/**
 * @summary Resolves a message's receipt state (`readAt`/`archivedAt`) with storage as the final
 * authority.
 *
 * The cached delivery edge is a PROJECTION of the SQLite row, and on a long-lived plane the two
 * can diverge durably: the source index can shadow or lose the fresh edge object, and the cached
 * copy then reads `readAt: null` forever — while every write path (`mark_read`'s durable persist,
 * the repair pass's re-link merge) treats the storage row as the truth. Both permissioned readers
 * (`listMessages`, `get_message`) resolve through this one helper so they cannot disagree: when
 * the cache claims "unread" for a receipt-shaped message, the committed storage row is consulted
 * before it is believed. Gated on a cache-null `readAt`, so fresh rows never pay the query;
 * direct DMs short-circuit (their receipt rides the shared MESSAGE node — one map object per id,
 * no index resolution in play).
 *
 * READ-ONLY by contract: a read path must not write the cache (the load-echo pollution `autoSave`
 * exists to suppress); a diverged cache converges through invalidation + this merge, never
 * through a mutation here.
 *
 * @param {Object}      messageNode   MESSAGE node record (cache-resolved).
 * @param {Object|null} deliveryEdge  Per-recipient DELIVERED_TO edge (cache-resolved), when found.
 * @param {String}      target        Normalized recipient identity.
 * @param {Boolean}     receiptShaped Whether the message can carry per-recipient receipts
 *     (broadcast or visible delivery edges); other shapes skip the storage probe.
 * @param {Function|null} [readStorageReceipt=null] Storage fallback `(messageId, target) => {readAt?, archivedAt?}`.
 * @returns {{readAt: String|null, archivedAt: String|null}}
 */
export function resolveReceiptState(messageNode, deliveryEdge, target, receiptShaped, readStorageReceipt = null) {
    let readAt     = getReceiptProperty(messageNode, deliveryEdge, 'readAt'),
        archivedAt = getReceiptProperty(messageNode, deliveryEdge, 'archivedAt');

    if (!readAt && receiptShaped && typeof readStorageReceipt === 'function') {
        const storageReceipt = readStorageReceipt(getRecordField(messageNode, 'id'), target) || {};

        if (storageReceipt.readAt)     readAt     = storageReceipt.readAt;
        if (storageReceipt.archivedAt) archivedAt = storageReceipt.archivedAt;
    }

    return {readAt, archivedAt};
}

/**
 * @summary Shapes a lifecycle receipt from a narrow-write outcome, without overstating any of them.
 *
 * `written` and `already-set` are both successful ends for the caller — the field holds the intended
 * value durably. The other two are not, and they fail differently: `no-storage` applied the mutation
 * in memory and loses it on restart, while `missing-row` applied it **nowhere** and the caller's
 * cached record no longer corresponds to a stored one. Reporting the second with the first's wording
 * tells an operator their change is in memory when it is not.
 *
 * The happy-path shape stays byte-identical to what callers consume; for `no-storage` the stricter
 * alternative (refusing the ack outright) is deliberately not taken because surfacing beats breaking.
 *
 * @param {Object} receipt Happy-path receipt; returned unchanged on success so the wire shape holds.
 * @param {String|Boolean} outcome A {@link RECEIPT_WRITE} member or legacy durability boolean.
 * @param {String} operation Operation name for the message.
 * @param {Object} [options]
 * @param {Function|null} [options.onWarn=null] Optional warning sink receiving the formatted warning string.
 * @returns {Object}
 */
export function receiptWithDurability(receipt, outcome, operation, {onWarn = null} = {}) {
    // Boolean call sites predate the outcome vocabulary; `true` meant "durable".
    if (outcome === true || outcome === RECEIPT_WRITE.written || outcome === RECEIPT_WRITE.alreadySet) {
        return receipt;
    }

    if (outcome === RECEIPT_WRITE.missingRow) {
        const warning = `${operation} did NOT apply: the record is no longer present in storage, and the in-memory copy was left unchanged rather than reporting a state that exists nowhere. Retry after refreshing the record.`;

        onWarn?.(`[MailboxService] ${warning}`);

        return {...receipt, status: 'not_applied', durable: false, retryable: true, warning};
    }

    const warning = `${operation} was applied in memory but NOT persisted: the graph database has no storage backing, so this state is lost on restart.`;

    onWarn?.(`[MailboxService] ${warning}`);

    return {...receipt, durable: false, warning};
}

/**
 * @summary Recovers the exact JSON-stringified `string[]` compatibility artifact emitted by
 * known failing MCP seats without widening the canonical `mark_read` contract.
 *
 * A real mailbox id always uses the `MESSAGE:` namespace. That makes a JSON array containing only
 * canonical message ids unambiguous with an ordinary scalar id. Invalid JSON, objects, primitive
 * arrays, and string arrays outside that namespace stay scalar so the existing not-found behavior
 * remains the loud failure mode. Empty arrays are accepted because the native array contract
 * already defines them as a clean no-op.
 *
 * Retire this compatibility normalizer once every registered MCP seat preserves a one-element
 * native array at the tool boundary.
 *
 * @param {String|String[]} messageId Canonical scalar/array input or a compatibility representation.
 * @returns {String|String[]} Native input shape consumed by `markRead`.
 */
export function normalizeMarkReadMessageIdInput(messageId) {
    if (typeof messageId !== 'string' || !messageId.trimStart().startsWith('[')) {
        return messageId;
    }

    try {
        const parsed = JSON.parse(messageId);

        if (
            Array.isArray(parsed) &&
            parsed.every(id => typeof id === 'string' && id.startsWith('MESSAGE:'))
        ) {
            return parsed;
        }
    } catch {
        // Preserve the scalar path and its existing error when this is not valid JSON.
    }

    return messageId;
}

/**
 * @summary True for the mailbox-only suppression cases a message NOT addressed to a peer may still
 * use: the tag allow-list (the session-sunset continuity self-DM, publication custody) and `[alert]`
 * audit subjects. A peer-addressed message never reaches this check — see {@link getWakeSuppressionRisk}.
 * @param {Object} args
 * @param {String} [args.subject='']
 * @param {String[]} [args.taggedConcepts=[]]
 * @returns {Boolean}
 */
export function isAllowedWakeSuppression({subject = '', taggedConcepts = []} = {}) {
    if (taggedConcepts.some(tag => WAKE_SUPPRESSION_ALLOWED_TAGS.has(tag) || WAKE_SUPPRESSION_ALLOWED_TAGS.has(normalizeConceptKey(tag)))) {
        return true;
    }

    return /^\[alert\]/i.test(subject);
}

/**
 * @summary Returns the wake-suppression-risk reason for an A2A message, or `null` when `wakeSuppressed`
 * is safe. The guard sits at message acceptance, so a message that must wake is refused with the
 * rule rather than silently flipped.
 *
 * A direct message to a peer always wakes (the operator, 2026-10-24: an idled-out seat runs no
 * mailbox poll, so a quiet 1:1 waits until its next boot). The address decides — never the sender's
 * judgement of the recipient's attention — which retires the awareness carve-out (quiet acks,
 * lane-progress, PR-opened FYIs to one peer) and the lead-role baton's tag exemption: the new lead
 * is exactly a seat that may have idled out. Fleet awareness goes to `AGENT:*`, quiet by default at
 * the resolution seam in `addMessage` (operator-directed 2026-07-26) and woken only by election.
 *
 * Outside that rule — a `human` sender (durable-quiet is steering's default mode), a `system`
 * sender (audit records), a `human` or `system` recipient (no wake route an idled seat depends on;
 * `requestPublish` custody rides this arm) and a seat's message to itself (the session-sunset
 * self-DM) — the pre-rule arms apply: the tag allow-list and `[alert]` subjects are safe; high
 * priority, a task or an actionable lifecycle subject are not.
 * @param {Object} args
 * @param {Boolean} args.wakeSuppressed
 * @param {String} args.to Canonical recipient: `@login` or `AGENT:*`.
 * @param {String|null} [args.sentBy=null] Canonical sender identity; equal to `to` on a self-DM.
 * @param {String} [args.subject='']
 * @param {String} [args.priority='normal']
 * @param {String[]} [args.taggedConcepts=[]]
 * @param {Object} [args.task]
 * @param {String} [args.senderPrincipalClass='unclassified'] Server-stamped sender class.
 * @param {String} [args.recipientPrincipalClass='unclassified'] The recipient identity's class,
 *   resolved the same way; an unknown recipient counts as a peer seat — the guard fails toward waking.
 * @returns {String|null}
 */
export function getWakeSuppressionRisk({wakeSuppressed, to, sentBy = null, subject = '', priority = 'normal', taggedConcepts = [], task, senderPrincipalClass = 'unclassified', recipientPrincipalClass = 'unclassified'} = {}) {
    if (!wakeSuppressed || senderPrincipalClass === 'human' || senderPrincipalClass === 'system' || !to?.startsWith('@')) {
        return null;
    }

    if (to !== sentBy && recipientPrincipalClass !== 'human' && recipientPrincipalClass !== 'system') {
        return 'a direct message to a peer (a peer address always wakes — operator rule, 2026-10-24)';
    }

    if (isAllowedWakeSuppression({subject, taggedConcepts})) {
        return null;
    }

    if (priority === 'high') {
        return 'high-priority direct message';
    }

    if (task) {
        return 'direct task message';
    }

    const pattern = WAKE_SUPPRESSION_ACTIONABLE_SUBJECTS.find(item => item.test(subject));

    return pattern ? 'actionable direct lifecycle subject' : null;
}

/**
 * @summary Creates a stable failed-execution result for invalid inputs or an unavailable adapter.
 * @param {'input-error'|'open-error'} state Failure class.
 * @param {String} error Operator-facing failure detail.
 * @param {Object} [context] Validated identifiers available at the failure boundary.
 * @returns {Object}
 */
export function createMailboxReadStateFailure(state, error, context={}) {
    return {
        ok: false,
        state,
        ...context,
        error
    }
}

/**
 * @summary Canonicalizes mailbox identities for diagnostic routing and production authorization.
 *
 * Direct `AGENT:<identity>` wrappers remain comparison-compatible, while persisted
 * `AGENT:<family>/<model>` aliases stay untouched because roster-based alias resolution belongs to
 * send-time validation. Direct values without an address-kind colon and legacy
 * `AGENT:<identity>` wrappers flow through `normalizeAgentIdentityNodeId`, which trims whitespace
 * and collapses any run of leading `@` characters.
 *
 * `MailboxService.sameMailboxIdentity()` normalizes both operands through this function before
 * send-policy, inbox-visibility, sender-retraction, and A2A Task authority decisions. Do not broaden
 * or narrow these rules for diagnostic convenience without preserving those production consumers.
 *
 * @param {*} identity Stored edge target or request-bound identity.
 * @returns {*} Canonical direct identity or unchanged non-direct mailbox address.
 */
export function normalizeMailboxIdentityForComparison(identity) {
    if (typeof identity !== 'string') return identity;
    if (identity.startsWith('AGENT:') && identity.includes('/')) return identity;
    if (identity === 'AGENT:*') return identity;
    if (identity.startsWith('AGENT:')) return normalizeAgentIdentityNodeId(identity.slice('AGENT:'.length));
    if (!identity.includes(':')) return normalizeAgentIdentityNodeId(identity);
    return identity
}

/**
 * @summary Validates and canonicalizes the message-scoped portion of a read-state request.
 * @param {Object} options
 * @param {String} options.messageId MESSAGE node id.
 * @param {String} options.recipient Direct recipient identity.
 * @returns {{messageId:String,recipient:String}}
 * @throws {Error} For invalid message or recipient identifiers.
 */
export function validateMailboxReadStateRequest({messageId, recipient}={}) {
    if (typeof messageId !== 'string' || !/^MESSAGE:[^\s]+$/.test(messageId)) {
        throw new Error('messageId must use the MESSAGE:<id> graph-node form.');
    }
    if (!isNonEmptyString(recipient)) {
        throw new Error('recipient must be a non-empty direct agent identity.');
    }

    const canonicalRecipient = normalizeAgentIdentityNodeId(recipient);
    if (
        typeof canonicalRecipient !== 'string' ||
        !canonicalRecipient.startsWith('@') ||
        canonicalRecipient === '@' ||
        canonicalRecipient.includes(':')
    ) {
        throw new Error('recipient must be a direct agent identity, not a role, human, or broadcast address.');
    }

    return {messageId, recipient: canonicalRecipient}
}

/**
 * @summary Creates a stable completed-inspection result, including anomaly observations.
 * @param {Object} context Common inspection identifiers.
 * @param {String} state Observed storage state.
 * @param {Object} [details] Route, carrier, or anomaly detail.
 * @returns {Object}
 * @private
 */
function observation(context, state, details={}) {
    return {
        ok     : true,
        state,
        ...context,
        route  : null,
        carrier: null,
        ...details
    }
}

/**
 * @summary Parses one persisted graph JSON record and classifies malformed or column-conflicting data.
 * @param {Object} row Raw SQLite row.
 * @param {'node'|'edge'} kind Graph record kind.
 * @returns {Object} Parsed record or a classified storage error.
 * @private
 */
function parseGraphRecord(row, kind) {
    let record;

    try {
        record = JSON.parse(row.data);
    } catch (error) {
        return {
            errorState: 'malformed-storage',
            error     : `${kind} row ${row.id} contains malformed JSON: ${error.message}`
        }
    }

    if (!isPlainObject(record)) {
        return {
            errorState: 'malformed-storage',
            error     : `${kind} row ${row.id} data must be a JSON object.`
        }
    }

    if (record.id !== row.id) {
        return {
            errorState: 'conflicting-storage',
            error     : `${kind} row ${row.id} disagrees with data.id ${String(record.id)}.`
        }
    }

    if (kind === 'edge') {
        for (const field of ['source', 'target', 'type']) {
            if (record[field] !== row[field]) {
                return {
                    errorState: 'conflicting-storage',
                    error     : `edge row ${row.id} column ${field}=${String(row[field])} disagrees with data.${field}=${String(record[field])}.`
                }
            }
        }
    }

    return {record}
}

/**
 * @summary Classifies a resolved carrier's `readAt` property without collapsing absence into null.
 * @param {Object} context Common inspection identifiers.
 * @param {'direct'|'broadcast'} route Resolved mailbox route.
 * @param {Object} carrier Machine-readable carrier identity.
 * @param {Object} properties Persisted carrier properties.
 * @returns {Object}
 * @private
 */
function classifyCarrierReadAt(context, route, carrier, properties) {
    if (!isPlainObject(properties)) {
        return observation(context, 'malformed-storage', {
            route,
            carrier,
            error: `${carrier.kind} ${carrier.rowId} has no object-shaped properties payload.`
        })
    }

    if (!Object.hasOwn(properties, 'readAt')) {
        return observation(context, 'malformed-storage', {
            route,
            carrier,
            error: `${carrier.kind} ${carrier.rowId} is missing properties.readAt; absence is not an explicit unread receipt.`
        })
    }

    const {readAt} = properties;
    if (readAt === null) {
        return observation(context, 'unread', {
            route,
            carrier: {...carrier, readAt: null}
        })
    }

    if (typeof readAt !== 'string') {
        return observation(context, 'malformed-storage', {
            route,
            carrier: {...carrier, readAt},
            error  : `${carrier.kind} ${carrier.rowId} properties.readAt must be null or an ISO timestamp string.`
        })
    }

    let canonical;
    try {
        canonical = new Date(readAt).toISOString();
    } catch {
        canonical = null;
    }

    if (canonical !== readAt) {
        return observation(context, 'malformed-storage', {
            route,
            carrier: {...carrier, readAt},
            error  : `${carrier.kind} ${carrier.rowId} properties.readAt is not a canonical ISO timestamp.`
        })
    }

    return observation(context, 'read', {
        route,
        carrier: {...carrier, readAt}
    })
}

/**
 * @summary Classifies one recipient's read-state from already-read raw message and edge rows.
 *
 * The adapters own bounded reads and authorization; this function owns every carrier, identity,
 * malformed-record, and topology decision. `context` may add adapter provenance such as the CLI's
 * explicit `dbPath`, but cannot override the validated message or recipient identifiers.
 *
 * @param {Object} options
 * @param {String} options.messageId MESSAGE node id.
 * @param {String} options.recipient Affected direct recipient identity.
 * @param {Object[]} [options.messageRows=[]] Raw `Nodes` rows containing `id` and `data`.
 * @param {Object[]} [options.edgeRows=[]] Raw `Edges` rows containing canonical columns and `data`.
 * @param {Object} [options.context={}] Adapter-specific result context.
 * @returns {Object} Stable completed-inspection observation envelope.
 */
export function classifyMailboxReadState({
    messageId,
    recipient,
    messageRows=[],
    edgeRows=[],
    context={}
}={}) {
    const validated        = validateMailboxReadStateRequest({messageId, recipient}),
        observationContext = {...context, ...validated};

    if (messageRows.length === 0) {
        return observation(observationContext, 'message-missing')
    }
    if (messageRows.length !== 1) {
        return observation(observationContext, 'conflicting-storage', {
            error: `Expected one MESSAGE row for ${validated.messageId}; found ${messageRows.length}.`
        })
    }

    const messageParsed = parseGraphRecord(messageRows[0], 'node');
    if (messageParsed.errorState) {
        return observation(observationContext, messageParsed.errorState, {error: messageParsed.error})
    }

    const message = messageParsed.record;
    if (message.label !== 'MESSAGE') {
        return observation(observationContext, 'conflicting-storage', {
            error: `Node ${validated.messageId} is stored with label ${String(message.label)}, not MESSAGE.`
        })
    }

    const edges = [];
    for (const row of edgeRows) {
        const parsed = parseGraphRecord(row, 'edge');
        if (parsed.errorState) {
            return observation(observationContext, parsed.errorState, {error: parsed.error})
        }

        edges.push(parsed.record);
    }

    const
        sentTo       = edges.filter(edge => edge.type === 'SENT_TO'),
        deliveries   = edges.filter(edge => edge.type === 'DELIVERED_TO'),
        directRoutes = sentTo.filter(edge =>
            normalizeMailboxIdentityForComparison(edge.target) === validated.recipient),
        broadcastRoutes     = sentTo.filter(edge => edge.target === 'AGENT:*'),
        recipientDeliveries = deliveries.filter(edge =>
            normalizeMailboxIdentityForComparison(edge.target) === validated.recipient);

    if (
        directRoutes.length > 1 ||
        broadcastRoutes.length > 1 ||
        (directRoutes.length > 0 && broadcastRoutes.length > 0) ||
        sentTo.length > 1
    ) {
        return observation(observationContext, 'conflicting-storage', {
            error: `Message ${validated.messageId} has an ambiguous SENT_TO topology: ${sentTo.map(edge => edge.target).join(', ')}.`
        })
    }

    if (directRoutes.length === 1) {
        if (deliveries.length > 0) {
            return observation(observationContext, 'conflicting-storage', {
                route: 'direct',
                error: `Direct message ${validated.messageId} also has ${deliveries.length} DELIVERED_TO carrier(s).`
            })
        }

        return classifyCarrierReadAt(
            observationContext,
            'direct',
            {kind: 'MESSAGE', rowId: validated.messageId},
            message.properties
        )
    }

    if (broadcastRoutes.length === 1) {
        if (recipientDeliveries.length === 0) {
            return observation(observationContext, 'recipient-carrier-missing', {
                route  : 'broadcast',
                carrier: {
                    kind     : 'DELIVERED_TO',
                    rowId    : null,
                    recipient: validated.recipient
                }
            })
        }
        if (recipientDeliveries.length > 1) {
            return observation(observationContext, 'conflicting-storage', {
                route: 'broadcast',
                error: `Broadcast ${validated.messageId} has ${recipientDeliveries.length} DELIVERED_TO carriers for ${validated.recipient}.`
            })
        }

        const delivery = recipientDeliveries[0];
        return classifyCarrierReadAt(
            observationContext,
            'broadcast',
            {
                kind     : 'DELIVERED_TO',
                rowId    : delivery.id,
                recipient: validated.recipient
            },
            delivery.properties
        )
    }

    if (deliveries.length > 0) {
        return observation(observationContext, 'conflicting-storage', {
            error: `Message ${validated.messageId} has DELIVERED_TO carrier(s) but no SENT_TO broadcast route.`
        })
    }

    return observation(observationContext, 'recipient-carrier-missing')
}

/**
 * @summary Builds the carrier-aware SQLite queries for a recipient's unread inbox snapshot and withheld count.
 *
 * Mirrors {@link classifyMailboxReadState}'s carrier split: direct `SENT_TO` messages carry `readAt`,
 * `archivedAt`, and `seenAt` on the `MESSAGE` node (`'Nodes'`), while receipt-backed broadcasts carry
 * them on the caller's `DELIVERED_TO` edge (`'Edges'`). Pure SQL string assembly — performs no I/O.
 *
 * Each carrier has one condition for what the snapshot takes, and what it withholds is the negation of that: no unread
 * row can be in both or in neither. `IS NOT` answers a missing `seenAt` or `priority` with yes or no, never with `NULL`.
 *
 * @param {Number}  variantCount Number of identity storage variants bound to each `IN (...)` clause.
 * @param {Object}  [options]
 * @param {Boolean} [options.includeUnseen=false] Include unseen direct messages and unseen broadcasts.
 * @param {Boolean} [options.includeUnseenBroadcasts=false] Include unseen broadcasts except `high` ones, while
 *   withholding unseen DMs.
 * @returns {{unreadSql: String, withheldSql: String}} Both bind the variants twice.
 */
export function buildUnreadMailboxSnapshotQueries(variantCount, {includeUnseen = false, includeUnseenBroadcasts = false} = {}) {
    const
        placeholders   = sqlPlaceholders(variantCount),
        isSeen         = alias => `json_extract(${alias}.data, '$.properties.seenAt') IS NOT NULL`,
        isNoAlarm      = `json_extract(n.data, '$.properties.priority') IS NOT 'high'`,
        takesDirect    = includeUnseen ? '1' : isSeen('n'),
        takesBroadcast = includeUnseen ? '1' : includeUnseenBroadcasts ? `${isSeen('e')} OR ${isNoAlarm}` : isSeen('e'),
        directBranch   = condition => `
            SELECT n.id AS messageId, 'Nodes' AS carrier, n.id AS recordId, 1 AS priority
            FROM Edges e INDEXED BY idx_edges_direct_message
            CROSS JOIN Nodes n INDEXED BY idx_nodes_unread_message ON n.id = e.source AND n.id LIKE 'MESSAGE:%'
            WHERE e.type = 'SENT_TO'
              AND e.target IN (${placeholders})
              AND +json_extract(n.data, '$.label') = 'MESSAGE'
              AND json_extract(n.data, '$.properties.readAt') IS NULL
              AND json_extract(n.data, '$.properties.archivedAt') IS NULL
              AND (${condition})`,
        broadcastBranch = condition => `
            SELECT n.id AS messageId, 'Edges' AS carrier, e.id AS recordId, 0 AS priority
            FROM Edges e INDEXED BY idx_edges_unread_receipt
            CROSS JOIN Nodes n ON n.id = e.source
            WHERE e.type = 'DELIVERED_TO'
              AND e.target IN (${placeholders})
              AND json_extract(e.data, '$.properties.readAt') IS NULL
              AND json_extract(e.data, '$.properties.archivedAt') IS NULL
              AND (${condition})
              AND +json_extract(n.data, '$.label') = 'MESSAGE'`;

    return {
        unreadSql  : `
            WITH unread_messages AS (
                ${directBranch(takesDirect)}
                UNION ALL
                ${broadcastBranch(takesBroadcast)}
            )
            SELECT messageId, carrier, recordId
            FROM unread_messages
            ORDER BY messageId, priority`,
        withheldSql: `
            SELECT COUNT(DISTINCT messageId) AS count
            FROM (
                ${directBranch(`NOT (${takesDirect})`)}
                UNION ALL
                ${broadcastBranch(`NOT (${takesBroadcast})`)}
            )`
    }
}
