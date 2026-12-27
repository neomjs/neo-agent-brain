import * as ReadModel from './fleetReadModelPrimitives.mjs';

/**
 * @module ai/services/fleet/fleetSessionMemoriesSource
 * @summary Brain-side, viewer-bound source for the Fleet cockpit's memories DRILL-IN: the
 * turn-level records of ONE session, as the single injected `get_session_memories` operation
 * returns them, passed through as a typed, fail-honest envelope. The summaries sibling serves the
 * DERIVED reading (session summaries); this source serves the AUTHORED depth those summaries
 * point at — same trust posture (the memory corpus is the deployment's settled team-visible
 * read; the plane's own sharing policy governs what the operation answers), same discipline:
 * no Fleet synthesis, ranking, cache, durable state, or permission simulation, and a failure
 * surfaces as an honest capability state, never a fabricated empty history.
 */

// MC session ids are UUID-shaped; the pane passes back exactly what a summary card carried.
// The pattern admits UUIDs and close cousins while refusing anything wire-injection-shaped —
// a mismatch is a caller bug worth surfacing, never something to coerce.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;

/**
 * @summary Create the process-lifetime Fleet session-memories source.
 *
 * The transport-stamped viewer is resolved at EACH call. The session is an explicit id the caller
 * names (a summary card is the expected pointer); the operation call carries the session and page,
 * nothing else — no viewer claim, no target-agent axis (the session's own records name their
 * authors; the wire never re-asserts attribution the records already carry).
 *
 * @param {Object} options
 * @param {Function} options.getSessionMemories Injected `get_session_memories` operation returning
 *     the parsed payload (`{sessionId, count, total, memories}`).
 * @param {Function} options.resolveViewerIdentity Returns the transport-stamped canonical @identity.
 * @param {Function} [options.now] Clock returning a Date/epoch/ISO value.
 * @returns {{readSessionMemories: Function}}
 */
export function createFleetSessionMemoriesSource({
    getSessionMemories,
    resolveViewerIdentity,
    now = () => new Date()
} = {}) {
    ReadModel.assertFunctions(
        [getSessionMemories, resolveViewerIdentity, now],
        'createFleetSessionMemoriesSource: getSessionMemories, resolveViewerIdentity, and now are required'
    );

    const resolveViewer = ReadModel.createCanonicalViewerResolver(resolveViewerIdentity, 'fleet session memories');

    return {
        /**
         * @summary Read one page of a session's turn-level memories through the source-owned
         * operation. Success passes the operation's rows through untouched under a `wired`
         * capability with the honest corpus `total`; an operation failure or unrecognized payload
         * becomes an `unavailable` envelope carrying zero rows — a wired empty page is claimed
         * ONLY when the operation itself answered one. A failure envelope additionally carries a
         * sanitized `detail` (whitespace-collapsed, credential-redacted, THEN 240-bounded via the
         * shared reduction) so the surface can say WHY beside the constant reason.
         * @param {Object} params
         * @param {String} params.sessionId The session whose turns to read — a summary card's pointer.
         * @param {Number} [params.offset] Paging offset into the session's turns.
         * @param {Number} [params.limit] Page size, 1..50.
         * @returns {Promise<Object>}
         */
        async readSessionMemories(params = {}) {
            const
                viewer    = await resolveViewer(),
                sessionId = params?.sessionId;

            if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
                throw new TypeError('fleet session memories: sessionId must be a canonical session id')
            }

            const
                offset     = ReadModel.validateOffset(params?.offset, 'fleet session memories'),
                limit      = ReadModel.validateLimit(params?.limit, 'fleet session memories'),
                capturedAt = new Date(ReadModel.toMs(now(), 'now', 'fleet session memories')).toISOString(),
                page       = {offset, limit};

            // one fact, two consumers: the envelope carries it to the operator surface, the
            // warn is the fleet child's own server-side copy — the memories sibling's proven
            // diagnosability contract, applied from birth here
            return ReadModel.readPagedSourceOperation({
                operation   : getSessionMemories,
                request     : {sessionId, limit, ...(offset > 0 ? {offset} : {})},
                capturedAt,
                shared      : {viewer, sessionId, page},
                logPrefix   : `session memories read failed (${sessionId})`,
                reasonPrefix: 'session-memories',
                resultKey   : 'memories',
                outputKey   : 'turns'
            })
        }
    }
}

export default createFleetSessionMemoriesSource;
