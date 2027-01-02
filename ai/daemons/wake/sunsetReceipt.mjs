import {activeWakeSubscriptionStatusSql}    from '../../services/memory-core/wakeSubscriptionStatusPolicy.mjs';
import {validateExplicitSessionOwnership}   from '../../services/memory-core/helpers/sessionBindingStore.mjs';
import {
    readActiveSeatSleep,
    readActiveVoluntarySleeps,
    readSeatSleepStatus
} from './seatSleep.mjs';
import {
    SUNSET_SUCCESSOR_TAG,
    TERMINAL_ROTATION_STATES,
    WAKE_BY_OPERATOR,
    holdsWakes,
    isAsleep,
    parseWakeAt
} from './sessionRotation.mjs';

/**
 * @module ai/daemons/wake/sunsetReceipt
 * @summary The graph reads and the one record write behind a session rotation: a seat's sunset
 * receipt, the turns and sessions around it, and the routes that can rotate a seat.
 *
 * Pure over an injected `better-sqlite3` handle: no Neo import, no config read, and no import of a
 * store package. Memory Core's wake hold reads it, so it must stay off the static path that the
 * host-barrel guard keeps free of store handles (`hostBarrelImportReach.spec.mjs`).
 *
 * @see ai/daemons/wake/sessionRotation.mjs
 * @see ai/daemons/orchestrator/scheduling/sessionRotation.mjs
 */

/**
 * The tag that makes a message to oneself a sunset handover.
 * @type {String}
 */
export const SUNSET_HANDOVER_TAG = 'sunset-protocol-handover';

/** @summary Matches a tag against a canonical bare slug or its tenant-qualified `concept:<scope>::<slug>` form. */
const hasConceptTag = (tags, slug) => Boolean(tags?.some(tag => tag === slug || (typeof tag === 'string' && tag.endsWith(`::${slug}`))));

/** @summary Matches a serialized JSON `taggedConcepts` column against a bare or tenant-qualified tag slug. */
const serializedTagsInclude = (tags, slug) => typeof tags === 'string' && (tags.includes(`"${slug}"`) || tags.includes(`::${slug}"`));

/** @summary A message id without its `MESSAGE:` prefix, so a marker's `inReplyTo` matches in either form. */
const bareMessageId = id => String(id ?? '').replace(/^MESSAGE:/, '');

/** @summary When a rotation stopped being open: its settle stamp, or its request when a settled record has none. */
const settledAt = rotation => rotation.completedAt || rotation.refusedAt || rotation.incompleteAt ||
    (TERMINAL_ROTATION_STATES.includes(rotation.state) ? rotation.requestedAt : null);

/** @summary Whether a rotation was open at `iso`: requested by then, and not settled before it. */
const isOpenAt = (rotation, iso) => !!rotation?.requestedAt && rotation.requestedAt <= iso && (!settledAt(rotation) || iso <= settledAt(rotation));

/**
 * @summary Parses the sunset subject's focus count without accepting truncated or unsafe numbers.
 * @param {String} subject
 * @returns {{named: Number, placed: Number}|null}
 */
export function parseFocusItemsReceipt(subject) {
    const match = typeof subject === 'string' && subject.match(/\bfocus items: (\d+), (\d+) placed\b/);

    if (!match) return null;

    const named = Number(match[1]), placed = Number(match[2]);

    return Number.isSafeInteger(named) && Number.isSafeInteger(placed) && placed <= named
        ? {named, placed}
        : null;
}

/**
 * How long after the writer's close another interval may still report progress and be its tail: the call that
 * saved reports its own end right after it.
 * @type {Number}
 */
export const WRITER_TAIL_MS = 5 * 1000;

/**
 * How long a handover waits for a save after it when its turn saved before it. A session that still works in
 * that time saves again, and that save is the close.
 * @type {Number}
 */
export const SAVED_FIRST_GRACE_MS = 5 * 60 * 1000;

/**
 * @summary The longest writer stamp value the store keeps, in characters. A hook stamp is a short hash or
 * turn id; anything longer is not one.
 * @type {Number}
 */
export const WRITER_STAMP_MAX_CHARS = 128;

/**
 * @summary The writer stamp a write keeps: the `writerKey` and `writerTurn` the seat's harness hook adds to
 * `add_message` and `add_memory`, each only as a non-empty string within {@link WRITER_STAMP_MAX_CHARS}.
 * A missing or malformed value leaves the write unstamped, and an unstamped write keeps today's verdict.
 * @param {Object} [stamp]
 * @param {*} [stamp.writerKey] A hash of seat and harness session; it never carries the session id itself.
 * @param {*} [stamp.writerTurn] The turn id the turn's presence interval also carries.
 * @returns {{writerKey?: String, writerTurn?: String}}
 */
export function writerStamp({writerKey, writerTurn} = {}) {
    const valid = value => typeof value === 'string' && value.length > 0 && value.length <= WRITER_STAMP_MAX_CHARS;

    return {...(valid(writerKey) ? {writerKey} : {}), ...(valid(writerTurn) ? {writerTurn} : {})}
}

/**
 * @summary Whether a message is a seat's own sunset handover or successor marker.
 * @param {Object} message
 * @param {String} message.from Canonical sender.
 * @param {String} message.to Canonical recipient.
 * @param {String[]} message.taggedConcepts
 * @returns {Boolean}
 */
export function isSunsetMessage({from, to, taggedConcepts}) {
    return from === to && (hasConceptTag(taggedConcepts, SUNSET_HANDOVER_TAG) || hasConceptTag(taggedConcepts, SUNSET_SUCCESSOR_TAG));
}

/**
 * @summary What a seat's own sunset message keeps beside its text: the Memory Core session that sent it, and the wake
 * time its handover names.
 *
 * A wrong or foreign explicit `originSessionId` is omitted rather than refusing the handover: the message still sends
 * without an `originSessionId`. Wake-time refusals stay fail-loud while the session that can correct them still runs.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {Object} message
 * @param {String} message.from Canonical sender.
 * @param {String} message.to Canonical recipient.
 * @param {String[]} message.taggedConcepts
 * @param {String|null} [message.serverSessionId] The request's resolved logical Memory Core session.
 * @param {String|null} [message.originSessionId] Caller-supplied originSessionId (kept under Option C when owner-validated and `serverSessionId` is absent; omitted when invalid or foreign).
 * @param {String} [message.wakeAt] {@link parseWakeAt}'s `value`.
 * @param {Boolean} [message.wakeEarly] `false` when no message may wake the seat before `wakeAt`.
 * @param {Number} message.now The plane's clock.
 * @returns {{originSessionId?: String, wakeAt?: String, wakeEarly?: Boolean}}
 */
export function sunsetProperties(db, {from, to, taggedConcepts, serverSessionId, originSessionId, wakeAt: requested, wakeEarly, now}) {
    const own        = from === to,
          isHandover = own && hasConceptTag(taggedConcepts, SUNSET_HANDOVER_TAG),
          isSunset   = isSunsetMessage({from, to, taggedConcepts});

    let resolvedSessionId = serverSessionId || null;

    if (!resolvedSessionId && isSunset && typeof originSessionId === 'string' && originSessionId.trim()) {
        const candidate  = originSessionId.trim(),
              ownerScope = typeof from === 'string' ? from.replace(/^@/, '') : null,
              ownership  = validateExplicitSessionOwnership(db, {
                  ownerScope,
                  sessionId             : candidate,
                  includeUnboundMemories: true
              });

        if (ownership.ok) {
            resolvedSessionId = candidate;
        }
    }

    const session = resolvedSessionId && isSunset ? {originSessionId: resolvedSessionId} : {};

    if (requested === undefined && wakeEarly === undefined) return session;

    if (!isHandover) {
        throw new Error(`wakeAt and wakeEarly belong to your own sunset handover: a message to yourself tagged '${SUNSET_HANDOVER_TAG}'.`)
    }

    const wakeAt = requested === undefined ? null : parseWakeAt(requested, now);

    if (wakeEarly !== undefined && (!wakeAt || wakeAt === WAKE_BY_OPERATOR)) {
        throw new Error('wakeEarly needs a wakeAt time: without one, no message can be early.')
    }

    if (wakeAt !== WAKE_BY_OPERATOR && !getActiveSessionRotateRoutes(db).some(route => route.properties.agentIdentity === from)) {
        throw new Error(`The plane cannot open ${from}'s next session: the seat has no rotation route, so nothing would wake it. Send the handover without wakeAt.`)
    }

    return {...session, wakeAt, ...(wakeEarly === false ? {wakeEarly} : {})}
}

/**
 * How many of a seat's newest messages {@link receiptReadStart} searches: three times the most any seat sent within one
 * lookback (160, 30 days to 2026-12-12).
 * @type {Number}
 */
const READ_START_SEARCH_LIMIT = 500;

/**
 * @summary Where a receipt read starts: the caller's lookback, counted from a handover older than it that still decides.
 *
 * A wake time may lie further ahead than any lookback reaches back, so two handovers can be older than the range and
 * decide in it. One is the seat's newest self-message while its seat still sleeps: it is the receipt. The other is the
 * last self-message before the range when its rotation was requested inside it: that request starts the minimum interval,
 * may still be open, and makes the next handover's writer prove its close. What decides about either (the turn that
 * wrote it, a predecessor's marker) lies before it, so the lookback counts from its `sentAt`.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} options
 * @param {String} options.sinceIso The caller's lookback.
 * @param {String} options.nowIso
 * @returns {String}
 */
function receiptReadStart(db, identity, {sinceIso, nowIso}) {
    const own = db.prepare(`
              SELECT json_extract(data, '$.properties.to')                          AS recipient,
                     json_extract(data, '$.properties.sentAt')                      AS sentAt,
                     json_extract(data, '$.properties.wakeAt')                      AS wakeAt,
                     json_extract(data, '$.properties.taggedConcepts')              AS tags,
                     json_extract(data, '$.properties.sessionRotation.state')       AS state,
                     json_extract(data, '$.properties.sessionRotation.requestedAt') AS requestedAt
              FROM Nodes
              WHERE id LIKE 'MESSAGE:%' AND json_extract(data, '$.properties.from') = ?
              ORDER BY json_extract(data, '$.properties.sentAt') DESC
              LIMIT ${READ_START_SEARCH_LIMIT}
          `).iterate(identity),
          lookbackMs = Date.parse(nowIso) - Date.parse(sinceIso),
          reachFor   = sentAt => new Date(Math.min(Date.parse(sinceIso), Date.parse(sentAt) - lookbackMs)).toISOString();

    let start = null;

    for (const {recipient, sentAt, wakeAt, tags, state, requestedAt} of own) {
        if (recipient !== identity || serializedTagsInclude(tags, SUNSET_SUCCESSOR_TAG)) continue;

        start ??= wakeAt && !TERMINAL_ROTATION_STATES.includes(state) ? reachFor(sentAt) : sinceIso;

        if (sentAt < start) return requestedAt >= start ? reachFor(sentAt) : start
    }

    return start ?? sinceIso
}

/**
 * @summary The plane's whole read of one seat's sunset receipt, for the rotation lane and the wake hold.
 *
 * The receipt is the seat's NEWEST self-addressed message sent at or after `sinceIso`, successor markers
 * aside, and only when that message is a sunset handover: any newer self-message that is not one (a
 * rescinding note) turns the rotation off. A seat that wrote no self-message in the range has no receipt.
 * A handover whose seat still sleeps stays the receipt however old it is, and one whose rotation was requested in the
 * range still counts as the previous one ({@link receiptReadStart}).
 * An amendment is no new receipt: a handover sent while an earlier one's rotation was open (requested,
 * not yet settled) and before that rotation's first successor marker folds into it. An open rotation
 * is returned before any later receipt, so a later handover never strands it. The successor is the
 * earliest marker whose `inReplyTo` names the receipt or one of its amendments; a marker replying to any
 * other message changes nothing.
 *
 * A handover sent after a successor marker that answered an earlier receipt (whether its rotation was
 * requested or not) has a predecessor: the old session may still write, and no Memory Core id proves which
 * generation did (a reconnect mints a new one, and a fresh session can inherit the old one).
 *
 * The receipt count is the summary lane's stamp, else the subject's own, else `'missing'`: a deferred
 * summary run never holds a rotation.
 *
 * The session reads key on the receipt's time. The old session is the one that saved the seat's newest
 * memory at or before the receipt. Without a predecessor, the receipt's own stamp (`originSessionId`, set at
 * the tool boundary) names it instead, which covers a reconnect before the close. With one, the stamp may be
 * the predecessor's late writer, so it never releases a live turn.
 *
 * **The receipt's turn ends at its writer's close.** One turn leaves several intervals whose turn ids never
 * join (the prompt's, a tool-progress beacon's, the one `add_memory` closes), and presence names no session,
 * so an interval alone cannot say whose turn it was. The writer's `add_memory` can: the interval it closes names
 * that memory (`closedBy`), and the memory names the writer's Memory Core session (the old session). The two are
 * joined by that id and never by their times, which one slow store pulls apart. The close is the earliest
 * interval that a save after the receipt closed; any other close is unattributed and authorizes nothing. A
 * session first seen after the receipt attributes nothing either: it may be the writer's reconnect or a new
 * session, so the turn then waits on presence alone.
 * - Before the close, the turn is live while any interval is, since an interval opened after the receipt may
 *   still be the writer's own tail.
 * - After it, the turn holds nothing. A prompted turn is then an interval that started after the receipt and
 *   is not the writer's tail (closed with it), or that progressed after the close: a person or another session.
 * - At any time, a memory after the receipt from a session that was already writing before it is another
 *   live session of the seat, and reads as a prompt.
 * - With no close and nothing live, a prompted turn is one started after the receipt.
 *
 * **A stamped writer attributes its own close** ({@link releaseByWriterStamp}): when the handover and a save
 * of its turn carry the hook's writer stamp, that save is the close whatever session it came under, and the
 * prompt and liveness evidence is re-read against it. Without the stamp, the reading above stands.
 *
 * **A prompt in the writer's own session starts no sleeping seat.** Before a wake time, the old session may still
 * answer a person ("good night"); that is no fresh session, and reading it as one would cancel the wake time with
 * nobody told. The writer's key tells the two apart, so without a stamp any prompt counts.
 *
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} options
 * @param {String} options.sinceIso Oldest `sentAt` a receipt may carry, unless its seat still sleeps.
 * @param {String} [options.nowIso=new Date().toISOString()] The clock a live turn is read against.
 * @returns {Object|null} `{receipt, oldSessionId, successor, promptedTurnAt, liveTurnUntil, writerClosedAt,
 * lastRequestedAt, predecessor}`, or `null` without a receipt. `receipt` is `{id, sentAt, focusItemsReceipt,
 * sessionRotation, wakeAt, wakeEarly}`: `wakeAt` is the handover's wake time or `null`, and `wakeEarly` whether a
 * message may wake the seat before it; `successor` is the marker's `{id, sentAt}` or `null`, and names no session, since
 * the marker carries no sender session and a memory saved after it may be another session's;
 * `liveTurnUntil` is the latest `expiresAt` among the unexpired active intervals while the receipt's
 * turn has no close, else `null`; `writerClosedAt` is that close, else `null`; `lastRequestedAt` is the
 * newest rotation request among the seat's OTHER self-messages in the range; `predecessor` is
 * `{successorAt}` for a receipt sent after a successor marker that answered an earlier receipt, else `null`.
 */
export function readSunsetReceipt(db, identity, {sinceIso: lookbackIso, nowIso = new Date().toISOString()}) {
    const bare     = identity.replace(/^@/, ''),
          sinceIso = receiptReadStart(db, identity, {sinceIso: lookbackIso, nowIso}),
          messages = db.prepare(`
              SELECT id, data FROM Nodes
              WHERE id LIKE 'MESSAGE:%'
                AND json_extract(data, '$.properties.sentAt') >= ?
                AND json_extract(data, '$.properties.from') IN (?, ?)
                AND json_extract(data, '$.properties.to') IN (?, ?)
              ORDER BY json_extract(data, '$.properties.sentAt') DESC, id DESC
          `).all(sinceIso, identity, bare, identity, bare).map(row => ({id: row.id, properties: JSON.parse(row.data).properties || {}})),
          isMarker   = message => hasConceptTag(message.properties.taggedConcepts, SUNSET_SUCCESSOR_TAG),
          isHandover = message => hasConceptTag(message.properties.taggedConcepts, SUNSET_HANDOVER_TAG),
          notes      = messages.filter(message => !isMarker(message)),
          newest     = notes[0];

    if (!newest || !isHandover(newest)) return null;

    // Walk the newest run of handovers (another self-message ends it) oldest first. A handover sent while
    // the current receipt's rotation is open, and before its first successor marker, amends it; a same-writer
    // handover sent before any rotation request folds into the current receipt (re-pointing `receipt` to the
    // newest turn so writer-stamp close stays on the turn that actually saved); any other handover starts a
    // receipt of its own. One sent after an answered receipt's marker has a predecessor that may still write,
    // so its writer must differ provably from that earlier session.
    const runEnd     = notes.findIndex(message => !isHandover(message)),
          run        = (runEnd === -1 ? notes : notes.slice(0, runEnd)).toReversed(),
          markers    = messages.filter(isMarker).toReversed(),
          firstReply = ids => markers.find(message => ids.has(bareMessageId(message.properties.inReplyTo))) || null;

    let receipt = null, chain = null, marker = null, predecessor = null, predecessorMarker = null, open = null;

    for (const handover of run) {
        const at = handover.properties.sentAt;

        if (receipt && isOpenAt(receipt.properties.sessionRotation, at) && !(marker && marker.properties.sentAt <= at)) {
            chain.add(bareMessageId(handover.id));
            marker = firstReply(chain);
            continue
        }

        const rotation = receipt?.properties.sessionRotation;

        const receiptKey = receipt && writerStamp(receipt.properties).writerKey,
              sameWriter = Boolean(receiptKey) && receiptKey === writerStamp(handover.properties).writerKey;

        if (receipt && !rotation?.requestedAt && sameWriter && !(marker && marker.properties.sentAt <= at)) {
            receipt = handover;
            chain.add(bareMessageId(handover.id));
            marker  = firstReply(chain);
            continue
        }

        const answered = marker && marker.properties.sentAt <= at;

        if (rotation?.requestedAt || answered) {
            if (rotation?.requestedAt && !TERMINAL_ROTATION_STATES.includes(rotation.state)) open = {receipt, chain, marker};
            // a request that found no successor ends the lineage; any answered receipt hands the predecessor on
            predecessor       = answered ? {successorAt: marker.properties.sentAt} : null;
            predecessorMarker = answered ? marker : null
        }

        receipt = handover;
        chain   = new Set([bareMessageId(handover.id)]);
        marker  = firstReply(chain)
    }

    // an open rotation settles first: a later receipt waits for it
    if (open) ({receipt, chain, marker} = open), predecessor = null, predecessorMarker = null;

    // The node id is `AGENT_TURN_PRESENCE:<identity>:<turnId>`, so a key range on the primary index
    // reads one seat's intervals without scanning every seat's.
    const turnRange        = [`AGENT_TURN_PRESENCE:${identity}:`, `AGENT_TURN_PRESENCE:${identity};`],
          {sentAt, wakeAt} = receipt.properties,
          ownKey           = wakeAt ? writerStamp(receipt.properties).writerKey : null,
          memory           = db.prepare(`
              SELECT json_extract(data, '$.properties.sessionId') AS sessionId
              FROM Nodes
              WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
                AND json_extract(data, '$.properties.agentIdentity') = ?
                AND json_extract(data, '$.properties.timestamp') <= ?
              ORDER BY json_extract(data, '$.properties.timestamp') DESC
              LIMIT 1
          `).get(identity, sentAt),
          oldSessionId = (!predecessor && receipt.properties.originSessionId) || memory?.sessionId || null,
          memories     = db.prepare(`
              SELECT id, json_extract(data, '$.properties.timestamp') AS at, json_extract(data, '$.properties.sessionId') AS sessionId
              FROM Nodes
              WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
                AND json_extract(data, '$.properties.agentIdentity') = ?
                AND json_extract(data, '$.properties.timestamp') >= ?
          `).all(identity, sinceIso),
          // Only the writer's own session attributes a close. One first seen after the receipt may be the
          // writer's reconnect or a new session, so it neither closes the turn nor refuses it.
          before       = new Set(memories.filter(row => row.at <= sentAt).map(row => row.sessionId)),
          after        = memories.filter(row => row.at > sentAt),
          writerSaves  = new Set(after.filter(row => row.sessionId === oldSessionId).map(row => row.id)),
          otherSaveAt  = after.filter(row => row.sessionId !== oldSessionId && before.has(row.sessionId)).map(row => row.at).sort()[0] || null,
          intervals    = db.prepare(`
              SELECT json_extract(data, '$.properties.startedAt') AS startedAt,
                     json_extract(data, '$.properties.lastProgressAt') AS lastProgressAt,
                     COALESCE(json_extract(data, '$.properties.status'), 'active') AS status,
                     json_extract(data, '$.properties.expiresAt') AS expiresAt,
                     json_extract(data, '$.properties.turnId') AS turnId,
                     json_extract(data, '$.properties.writerKey') AS writerKey,
                     json_extract(data, '$.properties.closedBy') AS closedBy
              FROM Nodes
              WHERE id >= ? AND id < ?
                AND COALESCE(json_extract(data, '$.properties.lastProgressAt'), json_extract(data, '$.properties.startedAt')) >= ?
          `).all(...turnRange, sinceIso),
          closes       = intervals.filter(row => row.status === 'terminal' && writerSaves.has(row.closedBy)),
          closedAt     = closes.map(row => row.lastProgressAt).sort()[0] || null,
          liveUntil    = closedAt ? null : intervals.filter(row => row.status === 'active' && row.expiresAt > nowIso)
                                                    .map(row => row.expiresAt).sort().at(-1) || null,
          prompted     = intervals.filter(row => !(ownKey && row.writerKey === ownKey)).flatMap(row => {
              if (!closedAt) return liveUntil || !(row.startedAt > sentAt) ? [] : [row.startedAt];

              return [
                  ...(row.startedAt > sentAt && !closes.includes(row) ? [row.startedAt] : []),
                  ...(Date.parse(row.lastProgressAt) > Date.parse(closedAt) + WRITER_TAIL_MS ? [row.lastProgressAt] : [])
              ]
          }),
          promptedAt   = [...prompted, ...(otherSaveAt ? [otherSaveAt] : [])].sort()[0] || null;

    const requestedAts = messages.filter(message => message !== receipt).map(message => message.properties.sessionRotation?.requestedAt).filter(Boolean),
          stamped      = releaseByWriterStamp(db, identity, {receipt, predecessorMarker, intervals, sinceIso, nowIso});

    return {
        receipt: {
            id               : receipt.id,
            sentAt,
            focusItemsReceipt: receipt.properties.focusItemsReceipt ?? parseFocusItemsReceipt(receipt.properties.subject) ?? 'missing',
            sessionRotation  : receipt.properties.sessionRotation ?? null,
            wakeAt           : wakeAt ?? null,
            wakeEarly        : wakeAt !== WAKE_BY_OPERATOR && receipt.properties.wakeEarly !== false
        },
        oldSessionId,
        successor      : marker ? {id: marker.id, sentAt: marker.properties.sentAt, originSessionId: marker.properties.originSessionId ?? null} : null,
        promptedTurnAt : stamped ? stamped.promptedAt : promptedAt || null,
        liveTurnUntil  : stamped ? stamped.liveTurnUntil : liveUntil || null,
        writerClosedAt : stamped ? stamped.closedAt : closedAt,
        lastRequestedAt: requestedAts.sort().at(-1) || null,
        predecessor
    }
}

/**
 * @summary Attributes a receipt's close by its writer's stamp, where the session reads cannot: the
 * `writerKey` and `writerTurn` the seat's harness hook stamps on `add_message` and `add_memory`
 * ({@link writerStamp}).
 *
 * The close is a save of the handover's own turn, by the handover's writer, at or after the handover. A turn that
 * saved first and sent its handover second is closed at the handover, once {@link SAVED_FIRST_GRACE_MS} brought no
 * later save; a turn that never saved has no close. After a predecessor, that writer
 * must be the one that sent the predecessor's successor marker, and every write of the seat since that marker
 * must carry its key: an unstamped write cannot prove a sole writer. Once attributed, the prompt evidence is read
 * against that close. A write from a later turn is a prompt, and so is any other interval that started after the
 * receipt or progressed after the close.
 * The writer's own turn is exempt by id. The writer's turn is live, holding the release, only through another
 * open interval that progressed while the writer's turn ran: a session's turns are sequential, so an open
 * interval of the same writer key that started at or before the writer's turn (`startedAt <= ownStart`) is
 * history whatever its last progress (covering async `PostToolUse` settlement across turns), while a
 * different-key or unstamped interval holds the release from `ownStart` onward and one last seen before the
 * writer's turn began is history. For a handover with a wake time, the writer key's later turns are no prompts
 * either ({@link readSunsetReceipt}); one still open at that time is live and holds the release.
 *
 * Anything short of that, a missing stamp included, returns `null` and the reading stays today's.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} reading
 * @param {Object} reading.receipt The receipt message `{id, properties}`.
 * @param {Object|null} reading.predecessorMarker The predecessor's successor marker, or `null` without one.
 * @param {Object[]} reading.intervals The seat's turn intervals in range.
 * @param {String} reading.sinceIso
 * @param {String} reading.nowIso
 * @returns {{closedAt: String, promptedAt: String|null, liveTurnUntil: String|null}|null}
 * @protected
 */
export function releaseByWriterStamp(db, identity, {receipt, predecessorMarker, intervals, sinceIso, nowIso}) {
    const {writerKey: key, writerTurn: turn} = writerStamp(receipt.properties);
    if (!key || !turn) return null;

    const bare   = identity.replace(/^@/, ''),
          sentAt = receipt.properties.sentAt,
          writes = [
              ...db.prepare(`
                  SELECT json_extract(data, '$.properties.sentAt') AS at, 0 AS save,
                         json_extract(data, '$.properties.writerKey') AS writerKey, json_extract(data, '$.properties.writerTurn') AS writerTurn
                  FROM Nodes
                  WHERE id LIKE 'MESSAGE:%' AND json_extract(data, '$.properties.from') IN (?, ?)
                    AND json_extract(data, '$.properties.sentAt') >= ? AND json_extract(data, '$.properties.sentAt') <= ?
              `).all(identity, bare, sinceIso, nowIso),
              ...db.prepare(`
                  SELECT json_extract(data, '$.properties.timestamp') AS at, 1 AS save,
                         json_extract(data, '$.properties.writerKey') AS writerKey, json_extract(data, '$.properties.writerTurn') AS writerTurn
                  FROM Nodes
                  WHERE json_extract(data, '$.label') = 'AGENT_MEMORY' AND json_extract(data, '$.properties.agentIdentity') = ?
                    AND json_extract(data, '$.properties.timestamp') >= ? AND json_extract(data, '$.properties.timestamp') <= ?
              `).all(identity, sinceIso, nowIso)
          ].map(row => ({at: row.at, save: row.save === 1, ...writerStamp(row)})),
          saves    = writes.filter(write => write.save && write.writerKey === key && write.writerTurn === turn).map(write => write.at).sort(),
          closedAt = saves.find(saved => saved >= sentAt) ||
              (saves.length && Date.parse(nowIso) - Date.parse(sentAt) >= SAVED_FIRST_GRACE_MS ? sentAt : null);

    if (!closedAt) return null;

    if (predecessorMarker) {
        const markAt = predecessorMarker.properties.sentAt;

        if (writerStamp(predecessorMarker.properties).writerKey !== key) return null;
        if (writes.some(write => write.at > markAt && write.writerKey !== key)) return null
    }

    const startsSeat = row => !receipt.properties.wakeAt || writerStamp(row).writerKey !== key,
          laterWrite = writes.filter(write => write.at > sentAt && write.writerTurn !== turn && startsSeat(write)).map(write => write.at),
          others     = intervals.filter(row => row.turnId !== turn),
          laterTurn  = others.filter(startsSeat).flatMap(row => [
              ...(row.startedAt > sentAt ? [row.startedAt] : []),
              ...(Date.parse(row.lastProgressAt) > Date.parse(closedAt) + WRITER_TAIL_MS ? [row.lastProgressAt] : [])
          ]),
          ownStart   = intervals.find(row => row.turnId === turn)?.startedAt
                    || writes.filter(write => write.writerKey === key && write.writerTurn === turn).map(write => write.at).sort()[0]
                    || sentAt;

    return {
        closedAt,
        promptedAt   : [...laterWrite, ...laterTurn].sort()[0] || null,
        liveTurnUntil: others.filter(row =>
            row.status === 'active'
            && row.expiresAt > nowIso
            && row.lastProgressAt >= ownStart
            && !(writerStamp(row).writerKey === key && row.startedAt <= ownStart)
        ).map(row => row.expiresAt).sort().at(-1) || null
    }
}

/**
 * @summary The message that wakes a sleeping seat before its time: the earliest unread high-priority direct
 * message to it. One its sender suppressed asks for no wake, so it waits like any other.
 * @param {Object} db
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} options
 * @param {String} options.sinceIso How far back an unread message counts: one that arrived while the seat wrote
 *   its handover has no other reader before the wake time.
 * @returns {{id: String, sentAt: String}|null}
 */
export function readEarlyWaker(db, identity, {sinceIso}) {
    return db.prepare(`
        SELECT id, json_extract(data, '$.properties.sentAt') AS sentAt
        FROM Nodes
        WHERE id LIKE 'MESSAGE:%'
          AND json_extract(data, '$.properties.sentAt') >= ?
          AND json_extract(data, '$.properties.to') = ?
          AND json_extract(data, '$.properties.from') <> ?
          AND json_extract(data, '$.properties.priority') = 'high'
          AND COALESCE(json_extract(data, '$.properties.wakeSuppressed'), 0) = 0
          AND json_extract(data, '$.properties.readAt') IS NULL
          AND json_extract(data, '$.properties.archivedAt') IS NULL
        ORDER BY json_extract(data, '$.properties.sentAt') ASC
        LIMIT 1
    `).get(sinceIso, identity, identity) ?? null
}

/**
 * @summary Counts the direct messages other senders addressed to a seat inside a span: the ones a wake
 * hold kept from its old session.
 * @param {Object} db
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} span
 * @param {String} span.afterIso Exclusive start.
 * @param {String} span.untilIso Inclusive end.
 * @returns {Number}
 */
export function countDirectMessagesBetween(db, identity, {afterIso, untilIso}) {
    return db.prepare(`
        SELECT COUNT(DISTINCT n.id) AS count
        FROM Edges e
        JOIN Nodes n ON n.id = e.source
        WHERE e.type = 'SENT_TO'
          AND e.target = ?
          AND json_extract(n.data, '$.properties.sentAt') > ?
          AND json_extract(n.data, '$.properties.sentAt') <= ?
          AND json_extract(n.data, '$.properties.from') NOT IN (?, ?)
    `).get(identity, afterIso, untilIso, identity, identity.replace(/^@/, '')).count
}

/**
 * @summary The active `SESSION_ROTATE` routes: one per seat the Fleet armed for rotation.
 * @param {Object} db
 * @returns {Object[]} `{id, properties}` WAKE_SUBSCRIPTION records.
 */
export function getActiveSessionRotateRoutes(db) {
    return db.prepare(`
        SELECT id, data
        FROM Nodes
        WHERE json_extract(data, '$.label') = 'WAKE_SUBSCRIPTION'
          AND json_extract(data, '$.properties.trigger') = 'SESSION_ROTATE'
          AND ${activeWakeSubscriptionStatusSql()}
    `).all().map(row => ({id: row.id, properties: JSON.parse(row.data).properties || {}}))
}

/** @summary A seat's receipt inside one rotation window (widened when a sleep just ended). */
const readRecentReceipt = (db, identity, {now, windowMs, sinceMs = null}) => {
    const startMs = sinceMs && sinceMs < now - windowMs ? sinceMs : now - windowMs;

    return readSunsetReceipt(db, identity, {sinceIso: new Date(startMs).toISOString(), nowIso: new Date(now).toISOString()})
};

/** @summary Distinct identities holding an open `wakeAt: 'operator'` sunset handover (even without a rotation route). */
function readOperatorSunsetIdentities(db) {
    return db.prepare(`
        SELECT DISTINCT json_extract(data, '$.properties.from') AS identity
        FROM Nodes
        WHERE id LIKE 'MESSAGE:%'
          AND json_extract(data, '$.properties.wakeAt') = ?
          AND json_extract(data, '$.properties.from') = json_extract(data, '$.properties.to')
          AND json_extract(data, '$.properties.sessionRotation.state') IS NULL
    `).all(WAKE_BY_OPERATOR).map(row => row.identity).filter(Boolean)
}

/** @summary Whether a non-rotatable seat holds an active `wakeAt: 'operator'` sunset handover. */
export function isOperatorSunsetHandoverAsleep(db, identity, {now, windowMs, manualWokenAt, heldUntil}) {
    const hasOpHandover = db.prepare(`
        SELECT 1
        FROM Nodes
        WHERE id LIKE 'MESSAGE:%'
          AND json_extract(data, '$.properties.from') = ?
          AND json_extract(data, '$.properties.to') = ?
          AND json_extract(data, '$.properties.wakeAt') = ?
          AND json_extract(data, '$.properties.sessionRotation.state') IS NULL
        LIMIT 1
    `).get(identity, identity, WAKE_BY_OPERATOR);

    if (!hasOpHandover) return false;

    const read = readRecentReceipt(db, identity, {now, windowMs});

    return read?.receipt.wakeAt === WAKE_BY_OPERATOR && isAsleep(read, now, {manualWokenAt, heldUntil})
}

/**
 * @summary Whether a seat is currently asleep via an open sunset handover (ignoring voluntary `SEAT_SLEEP`).
 * @param {Object} db
 * @param {String} identity Canonical `@<identity>`.
 * @param {Number} now Epoch ms.
 * @param {Number} [windowMs=3600000] Fallback lookback window (handovers with `wakeAt` widen automatically).
 * @returns {Boolean}
 */
export function hasActiveSunsetSleep(db, identity, now, windowMs = 60 * 60 * 1000) {
    const status           = readSeatSleepStatus(db, identity, now),
          hasRotationRoute = getActiveSessionRotateRoutes(db).some(route => route.properties.agentIdentity === identity);

    if (hasRotationRoute) {
        return isAsleep(readRecentReceipt(db, identity, {now, windowMs}), now, {
            manualWokenAt: status.manualWokenAt,
            heldUntil    : status.heldUntil
        })
    }

    return isOperatorSunsetHandoverAsleep(db, identity, {
        now,
        windowMs,
        manualWokenAt: status.manualWokenAt,
        heldUntil    : status.heldUntil
    })
}

/**
 * @summary Whether the plane holds a seat's wakes — either for voluntary seat sleep (`SEAT_SLEEP`) or for
 * its session rotation / operator-only sunset handover ({@link holdsWakes}).
 * @param {Object} db
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} options
 * @param {Number} options.now
 * @param {Number} options.windowMs
 * @returns {Boolean}
 */
export function holdsSeatWakes(db, identity, {now, windowMs}) {
    const status = readSeatSleepStatus(db, identity, now);

    if (status.asleep) return true;

    const hasRotationRoute = getActiveSessionRotateRoutes(db).some(route => route.properties.agentIdentity === identity);

    if (hasRotationRoute) {
        const sinceMs = status.lastSleepSince ? Date.parse(status.lastSleepSince) : null,
              read    = readRecentReceipt(db, identity, {now, windowMs, sinceMs});

        return holdsWakes({
            hasRotationRoute,
            read,
            now,
            windowMs,
            manualWokenAt: status.manualWokenAt,
            heldUntil    : status.heldUntil
        })
    }

    return isOperatorSunsetHandoverAsleep(db, identity, {
        now,
        windowMs,
        manualWokenAt: status.manualWokenAt,
        heldUntil    : status.heldUntil
    })
}

/**
 * @summary Detailed sleeping-seat records across all harnesses and families, merging voluntary `SEAT_SLEEP`
 * records with open sunset handovers that named a wake time.
 * @param {Object} db
 * @param {Object} options
 * @param {Number} options.now
 * @param {Number} options.windowMs
 * @returns {Map<String, {wakeAt: String, wakeEarly: Boolean, since: String|null, reason: String|null, source: String}>}
 */
export function readSleepingSeatDetails(db, {now, windowMs}) {
    const details    = new Map(),
          voluntary  = readActiveVoluntarySleeps(db, now),
          candidates = new Set([
              ...getActiveSessionRotateRoutes(db).map(route => route.properties.agentIdentity),
              ...readOperatorSunsetIdentities(db)
          ]);

    for (const [identity, sleep] of voluntary) {
        details.set(identity, {
            wakeAt   : sleep.wakeAt,
            wakeEarly: sleep.wakeEarly,
            since    : sleep.since,
            reason   : sleep.reason,
            source   : sleep.source
        })
    }

    for (const identity of candidates) {
        const status = readSeatSleepStatus(db, identity, now),
              read   = readRecentReceipt(db, identity, {now, windowMs});

        if (!isAsleep(read, now, {manualWokenAt: status.manualWokenAt, heldUntil: status.heldUntil})) continue;

        const existing = details.get(identity);
        if (!existing) {
            details.set(identity, {
                wakeAt   : read.receipt.wakeAt,
                wakeEarly: read.receipt.wakeAt === WAKE_BY_OPERATOR ? false : read.receipt.wakeEarly !== false,
                since    : read.receipt.sentAt,
                reason   : null,
                source   : 'sunset_handover'
            });
            continue
        }

        const pickSunset = read.receipt.wakeAt === WAKE_BY_OPERATOR
            || (existing.wakeAt !== WAKE_BY_OPERATOR && Date.parse(read.receipt.wakeAt) > Date.parse(existing.wakeAt));

        if (pickSunset) {
            details.set(identity, {
                ...existing,
                wakeAt: read.receipt.wakeAt
            })
        }
    }

    return details
}

/**
 * @summary Reason string explaining why a seat's wakes are currently held, or `null` when wakes may deliver.
 * @param {Object} db
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} options
 * @param {Number} options.now
 * @param {Number} options.windowMs
 * @returns {String|null}
 */
export function describeSeatWakeHold(db, identity, {now, windowMs}) {
    const activeSleep = readActiveSeatSleep(db, identity, now);

    if (activeSleep) {
        return `held while the seat sleeps until ${activeSleep.wakeAt}`
    }

    return holdsSeatWakes(db, identity, {now, windowMs})
        ? 'held for the seat\'s session rotation: its newest self-message is a sunset handover'
        : null
}

/**
 * @summary The seats that sleep on purpose (voluntary `set_seat_sleep` or sunset handover `wakeAt`),
 * with their wake times.
 * @param {Object} db
 * @param {Object} options
 * @param {Number} options.now
 * @param {Number} options.windowMs
 * @returns {Object} Identity → a UTC ISO time, or {@link WAKE_BY_OPERATOR}.
 */
export function readSleepingSeats(db, {now, windowMs}) {
    const details = readSleepingSeatDetails(db, {now, windowMs});

    return Object.fromEntries([...details.entries()].map(([identity, entry]) => [identity, entry.wakeAt]))
}

/**
 * @summary Both the terse `{[identity]: wakeAt}` map and verbose per-seat details in one pass.
 * @param {Object} db
 * @param {Object} options
 * @param {Number} options.now
 * @param {Number} options.windowMs
 * @returns {{asleep: Object, details: Map<String, Object>}}
 */
export function readSleepingSeatsProjection(db, {now, windowMs}) {
    const details = readSleepingSeatDetails(db, {now, windowMs});

    return {
        asleep : Object.fromEntries([...details.entries()].map(([identity, entry]) => [identity, entry.wakeAt])),
        details
    }
}

/**
 * @summary Records a receipt's rotation state on the handover node, field-only like the receipt count.
 * @param {Object} db
 * @param {String} id Handover message id.
 * @param {Object} record The `sessionRotation` record.
 */
export function writeSessionRotation(db, id, record) {
    db.prepare("UPDATE Nodes SET data = json_set(data, '$.properties.sessionRotation', json(?)) WHERE id = ?")
        .run(JSON.stringify(record), id)
}
