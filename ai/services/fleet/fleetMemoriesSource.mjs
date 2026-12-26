/**
 * @module ai/services/fleet/fleetMemoriesSource
 * @summary Brain-side, viewer-bound source for the Fleet cockpit's memories view. It invokes the
 * single injected `get_all_summaries` operation for one explicit target agent and passes the
 * result through as a typed, fail-honest envelope of session summaries. There is no Fleet
 * synthesis, ranking, cache, durable state, or permission simulation on this path: the summary
 * corpus is the deployment's settled team-visible cross-author read, and a failure surfaces as an
 * honest capability state, never a fabricated empty history.
 */

import * as ReadModel from './fleetReadModelPrimitives.mjs';

/**
 * @summary Create the process-lifetime Fleet memories source.
 *
 * The transport-stamped viewer is resolved at EACH call. The target agent is an explicit canonical
 * `@identity` (defaulting to the viewer); the `@me` alias is rejected because aliases have no place
 * at a trust boundary — the wire carries concrete identities only. The operation call carries the
 * target, page, and nothing else: no viewer claim, no projection axis (session summaries have no
 * private half — the corpus is the deployment's team-visible read per its own sharing policy).
 *
 * @param {Object} options
 * @param {Function} options.getAllSummaries Injected `get_all_summaries` operation returning the
 *     parsed payload (`{count, total, summaries}`).
 * @param {Function} options.resolveViewerIdentity Returns the transport-stamped canonical @identity.
 * @param {Function} [options.now] Clock returning a Date/epoch/ISO value.
 * @returns {{readMemories: Function}}
 */
export function createFleetMemoriesSource({
    getAllSummaries,
    resolveViewerIdentity,
    now = () => new Date()
} = {}) {
    ReadModel.assertFunctions(
        [getAllSummaries, resolveViewerIdentity, now],
        'createFleetMemoriesSource: getAllSummaries, resolveViewerIdentity, and now are required'
    );

    const resolveViewer = ReadModel.createCanonicalViewerResolver(resolveViewerIdentity, 'fleet memories');

    return {
        /**
         * @summary Read one page of an agent's session summaries through the source-owned
         * operation. Success passes the operation's rows through untouched under a `wired`
         * capability with the honest corpus `total`; an operation failure or unrecognized payload
         * becomes an `unavailable` envelope carrying zero rows — a wired empty page is claimed
         * ONLY when the operation itself answered one. A failure envelope additionally carries a
         * sanitized `detail` (whitespace-collapsed, 240-bounded, credential-redacted) so the
         * surface can say WHY beside the constant reason — absence of the field means the error
         * had no legible message, never that nothing failed.
         * @param {Object} [params]
         * @param {String} [params.agentIdentity] Canonical `@identity` target; defaults to the viewer.
         * @param {Number} [params.offset] Paging offset into the target's summaries, newest-first.
         * @param {Number} [params.limit] Page size, 1..50.
         * @returns {Promise<Object>}
         */
        async readMemories(params = {}) {
            const viewer = await resolveViewer();

            let target = params?.agentIdentity === undefined || params?.agentIdentity === null
                ? viewer
                : params.agentIdentity;

            if (target === '@me') {
                throw new TypeError('fleet memories: the @me alias is not admitted on this wire — name the concrete identity')
            }

            if (typeof target !== 'string' || !ReadModel.CANONICAL_IDENTITY.test(target)) {
                throw new TypeError('fleet memories: agentIdentity must be a canonical @identity')
            }

            const
                offset     = ReadModel.validateOffset(params?.offset, 'fleet memories'),
                limit      = ReadModel.validateLimit(params?.limit, 'fleet memories'),
                capturedAt = new Date(ReadModel.toMs(now(), 'now', 'fleet memories')).toISOString(),
                page       = {offset, limit};

            // one fact, two consumers: the envelope carries it to the operator surface, the
            // warn is the fleet child's own copy — the log line whose absence made this
            // failure class silently undiagnosable server-side
            return ReadModel.readPagedSourceOperation({
                operation   : getAllSummaries,
                request     : {agentIdentity: target, limit, ...(offset > 0 ? {offset} : {})},
                capturedAt,
                shared      : {viewer, target, page},
                logPrefix   : `memories read failed (${target})`,
                reasonPrefix: 'memories',
                resultKey   : 'summaries',
                outputKey   : 'sessions'
            })
        }
    }
}

export default createFleetMemoriesSource;
