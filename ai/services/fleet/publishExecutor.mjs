/**
 * @module ai/services/fleet/publishExecutor
 * @summary Fleet-side outbound social publish executor operating under Fleet credential custody.
 *
 * Exposes three primary verbs to the Fleet Manager's operator-facing bridge (never to agent seats):
 * - {@link publish} — executes an approved `requestPublish` revision at most once under custody:
 *   reads the `(peer, channel)` switch at publish time, verifies the revision digest against the
 *   approval/attestation and immutable media byte digests, reserves `publishing` in `MailboxService`
 *   (`transitionPublishState`) before any platform HTTP call, uploads the verified media bytes under
 *   the account's own credential from Fleet custody, and records `published` with the provider id
 *   and read-back (storing `textAsPublished` beside `textAsRequested`). On crash or lost
 *   acknowledgement after `publishing` is reserved, the next run reconciles against the account's
 *   recent posts created at or after `reservedAt` before any retry — adopting a single positive
 *   match as `published` or recording `unresolved` when zero or multiple candidates match.
 * - {@link readMetrics} — reads owned-object metrics (`public_metrics` + `non_public_metrics` on X
 *   or organization-page statistics on LinkedIn) tagged with `{source, window, claimClass}`,
 *   reporting any unavailable metric as `'unknown'`, never `0`.
 * - {@link reply} — present in the module contract and disabled until X's reply automation
 *   classification is settled against the primary rules or written approval from X.
 *
 * Every publication-state read and write binds directly to `MailboxService`'s single-writer verbs
 * (`getMessage`, `transitionPublishState`, `approvePublishRevision`, `attestPublishRevision`) and
 * shares `computePublishRevisionDigest` via `ai/services/memory-core/helpers/publishDigest.mjs`.
 * Custody rotation and live HTTP platform adapters live in sibling modules
 * `ai/services/fleet/fleetCustodyStore.mjs` and `ai/services/fleet/socialPlatformClient.mjs`.
 */

import crypto                       from 'node:crypto';
import {createTenantFamilyResolver} from '../graph/tenantFamilyRoster.mjs';
import {
    PUBLISH_LOCK_TIMEZONE,
    computePublishRevisionDigest,
    matchesRequestedPublishText,
    parsePublishSchedule
} from '../memory-core/helpers/publishDigest.mjs';
import {
    PUBLISH_CHANNELS,
    SWITCH_STATES,
    SWITCH_STATE_RANK,
    isValidSwitchState,
    REFUSAL_CODES,
    LINKEDIN_TOKEN_MAX_AGE_MS,
    X_REFRESH_MARGIN_MS,
    scrubSecrets,
    createFleetCustodyStore,
    createPublishSwitchStore
} from './fleetCustodyStore.mjs';
import {
    RECONCILE_RECENT_POSTS_LIMIT,
    createSocialPlatformClient
} from './socialPlatformClient.mjs';

export {
    PUBLISH_LOCK_TIMEZONE,
    computePublishRevisionDigest,
    matchesRequestedPublishText,
    parsePublishSchedule,
    PUBLISH_CHANNELS,
    SWITCH_STATES,
    SWITCH_STATE_RANK,
    isValidSwitchState,
    REFUSAL_CODES,
    LINKEDIN_TOKEN_MAX_AGE_MS,
    X_REFRESH_MARGIN_MS,
    RECONCILE_RECENT_POSTS_LIMIT,
    scrubSecrets,
    createFleetCustodyStore,
    createPublishSwitchStore,
    createSocialPlatformClient
};

/**
 * Closed v1 outbound post formats.
 * @type {Readonly<{post: 'post', linkReply: 'link-reply', reply: 'reply'}>}
 */
export const PUBLISH_FORMATS = Object.freeze({
    post     : 'post',
    linkReply: 'link-reply',
    reply    : 'reply'
});

/**
 * Closed five-state publication sub-state machine stored under the request id in `MailboxService`.
 * @type {Readonly<{queued: 'queued', publishing: 'publishing', published: 'published', refused: 'refused', unresolved: 'unresolved'}>}
 */
export const PUBLICATION_STATES = Object.freeze({
    queued    : 'queued',
    publishing: 'publishing',
    published : 'published',
    refused   : 'refused',
    unresolved: 'unresolved'
});

/**
 * Primary policy source named by every reply-classification refusal.
 * @type {String}
 */
export const REPLY_CLASSIFICATION_PRIMARY_SOURCE = 'https://help.x.com/en/rules-and-policies/x-automation';

/**
 * Canonical metric keys returned by {@link readMetrics} per channel. Any metric absent, `null`,
 * `undefined`, or non-finite in the platform response is reported as `'unknown'`, never `0`.
 * @type {Readonly<Record<String, ReadonlyArray<String>>>}
 */
export const CHANNEL_METRIC_KEYS = Object.freeze({
    x: Object.freeze([
        'impressions',
        'likes',
        'reposts',
        'replies',
        'quotes',
        'bookmarks',
        'url_link_clicks',
        'user_profile_clicks',
        'engagements'
    ]),
    linkedin: Object.freeze([
        'impressions',
        'uniqueImpressions',
        'clicks',
        'likes',
        'comments',
        'shares',
        'engagement'
    ])
});

const X_METRIC_FIELD_ALIASES = Object.freeze({
    impressions: ['impressions', 'impression_count'],
    likes      : ['likes', 'like_count'],
    reposts    : ['reposts', 'retweet_count', 'repost_count'],
    replies    : ['replies', 'reply_count'],
    quotes     : ['quotes', 'quote_count'],
    bookmarks  : ['bookmarks', 'bookmark_count']
});

const X_RAW_COUNT_ALIAS_KEYS = new Set(
    Object.entries(X_METRIC_FIELD_ALIASES).flatMap(([key, aliases]) => aliases.filter(alias => alias !== key))
);

const CHANNEL_METRIC_DEFAULTS = Object.freeze({
    [PUBLISH_CHANNELS.x]       : Object.freeze({source: 'x-v2-owned-object-metrics', window: '30d'}),
    [PUBLISH_CHANNELS.linkedin]: Object.freeze({source: 'linkedin-community-management-api', window: 'lifetime'})
});

const METRIC_META_KEYS = new Set([
    'public_metrics', 'non_public_metrics', 'statistics', 'metrics',
    'source', 'window', 'claimClass', 'providerId', 'channel', 'account'
]);

const SECRET_KEY_PATTERN = /(token|secret|password|credential|authorization|api[_-]?key|private[_-]?key|client[_-]?secret|refresh[_-]?token|access[_-]?token)/i;

/**
 * @summary Parses an ISO timestamp string or numeric epoch value into epoch milliseconds, returning
 * `NaN` when absent or unparseable.
 * @param {Number|String|Date|null|undefined} value
 * @returns {Number}
 */
function parseEpochMs(value) {
    return typeof value === 'number' ? value : (value ? Date.parse(String(value)) : NaN);
}

/**
 * @summary Prefixes `reason` with `${code} — ` unless it already begins with that prefix.
 * @param {String} code
 * @param {String} reason
 * @returns {String}
 */
function formatRefusalReason(code, reason) {
    return reason.startsWith(`${code} — `) ? reason : `${code} — ${reason}`;
}

/**
 * @summary Builds a standard refusal response `{ok: false, ..., refused, ..., reason}`, optionally
 * prefixing `reason` with `${refused} — `.
 * @param {String}      refused
 * @param {String}      reason
 * @param {Object|null} [extra=null]
 * @param {Boolean}     [prefix=false]
 * @returns {Object}
 */
function refusalResponse(refused, reason, extra = null, prefix = false) {
    const formatted = prefix ? formatRefusalReason(refused, reason) : reason;
    if (!extra) {
        return {ok: false, refused, reason: formatted};
    }
    const {state, publicationState, ...rest} = extra;
    return {
        ok: false,
        ...(Object.hasOwn(extra, 'state') ? {state} : {}),
        ...(publicationState !== undefined ? {publicationState} : {}),
        refused,
        ...rest,
        reason: formatted
    };
}

/**
 * @summary Reads a message record from `MailboxService#getMessage({messageId})`, returning `null`
 * when the verb is absent or the message does not exist.
 * @param {Object} mailbox
 * @param {String} messageId
 * @returns {Promise<Object|null>}
 */
async function readMailboxMessage(mailbox, messageId) {
    if (typeof mailbox?.getMessage !== 'function' || typeof messageId !== 'string' || !messageId) {
        return null;
    }

    try {
        const record = await mailbox.getMessage({messageId});
        return record && typeof record === 'object' ? record : null;
    } catch {
        return null;
    }
}

/**
 * @summary Invokes `MailboxService#transitionPublishState` and verifies that the transition was
 * durably accepted into the requested target state. Fails closed when the write verb is missing,
 * returns `false`/`undefined`, or throws.
 * @param {Object} mailbox
 * @param {Object} transition
 * @returns {Promise<{ok: Boolean, publication?: Object, state?: String, refused?: String, reason?: String}>}
 */
async function transitionMailboxPublishState(mailbox, transition) {
    if (typeof mailbox?.transitionPublishState !== 'function') {
        return refusalResponse(REFUSAL_CODES.publishingInFlight, 'mailbox.transitionPublishState verb is required to mutate publication state');
    }

    let result;
    try {
        result = await mailbox.transitionPublishState({
            taskId         : transition.requestId,
            messageId      : transition.requestId,
            newState       : transition.state,
            revisionDigest : transition.revisionDigest,
            attemptId      : transition.attemptId,
            reservedAt     : transition.reservedAt,
            providerId     : transition.providerId,
            textAsPublished: transition.textAsPublished,
            readback       : transition.readback,
            readbackAt     : transition.readbackAt,
            refusalReason  : transition.refusalReason
        });
    } catch (error) {
        return refusalResponse(error?.code ?? REFUSAL_CODES.publishingInFlight, error?.message || String(error), {
            state: error?.publicationState ?? undefined
        });
    }

    if (!result || typeof result !== 'object' || result.success === false || result.ok === false || result.publication?.state !== transition.state) {
        return refusalResponse(
            result?.refused ?? result?.code ?? REFUSAL_CODES.publishingInFlight,
            result?.reason ?? `mailbox.transitionPublishState did not confirm state '${transition.state}'`,
            {state: result?.publication?.state ?? result?.state ?? undefined}
        );
    }

    return {ok: true, publication: result.publication};
}

/**
 * @summary Builds an internal validation refusal `{ok: false, code, reason}` prefixed with
 * `${code} — ` unless `reason` already begins with that prefix.
 * @param {String} code
 * @param {String} reason
 * @returns {{ok: Boolean, code: String, reason: String}}
 */
function refuse(code, reason) {
    return {ok: false, code, reason: formatRefusalReason(code, reason)};
}

/**
 * @summary Transitions a publish request in `MailboxService` using shared request context plus
 * per-transition fields, defaulting `textAsPublished` to `null`.
 * @param {Object} mailbox
 * @param {Object} context
 * @param {String} context.requestId
 * @param {Number} context.revisionNumber
 * @param {String} context.revisionDigest
 * @param {String} context.textAsRequested
 * @param {String} state
 * @param {Object} [fields={}]
 * @returns {Promise<{ok: Boolean, publication?: Object, state?: String, refused?: String, reason?: String}>}
 */
function transitionPublishRequest(mailbox, {requestId, revisionNumber, revisionDigest, textAsRequested}, state, fields = {}) {
    return transitionMailboxPublishState(mailbox, {
        requestId,
        state,
        revisionNumber,
        revisionDigest,
        textAsRequested,
        textAsPublished: null,
        ...fields
    });
}

/**
 * @summary Assembles a canonical `published` result payload shared across idempotent no-op,
 * post-crash reconciliation, and fresh publish paths.
 * @param {Object}      context
 * @param {String}      context.requestId
 * @param {Number}      context.revisionNumber
 * @param {String}      context.revisionDigest
 * @param {String}      context.textAsRequested
 * @param {Object}      fields
 * @param {Boolean}     fields.noop
 * @param {Boolean}     [fields.reconciled]
 * @param {String|null} fields.attemptId
 * @param {String|null} fields.providerId
 * @param {Object}      [fields.readback]
 * @param {String|null} fields.readbackAt
 * @param {String|null} fields.textAsPublished
 * @returns {Object}
 */
function buildPublishedResponse(context, fields) {
    return {
        ok   : true,
        state: PUBLICATION_STATES.published,
        noop : fields.noop,
        ...(fields.reconciled !== undefined ? {reconciled: fields.reconciled} : {}),
        requestId     : context.requestId,
        attemptId     : fields.attemptId,
        revisionNumber: context.revisionNumber,
        revisionDigest: context.revisionDigest,
        providerId    : fields.providerId,
        ...(fields.readback !== undefined ? {readback: fields.readback} : {}),
        readbackAt     : fields.readbackAt,
        textAsRequested: context.textAsRequested,
        textAsPublished: fields.textAsPublished
    };
}

/**
 * @summary Normalizes a `requestPublish` message returned by `MailboxService#getMessage` into
 * `{requestId, requester, revisions, currentRevision, publication}`.
 * @param {Object} raw
 * @returns {Object|null}
 */
function normalizeRequestRecord(raw) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }

    const requestId = raw.messageId ?? raw.requestId ?? raw.id ?? null,
          requester = raw.from ?? raw.requester ?? raw.createdBy ?? null,
          task      = raw.task ?? raw,
          revisions = Array.isArray(raw.revisions)
              ? raw.revisions
              : (Array.isArray(task.revisions)
                  ? task.revisions
                  : (raw.revision ? [raw.revision] : (task.revision ? [task.revision] : [])));

    const latestFromList  = revisions.length > 0 ? revisions[revisions.length - 1] : null,
          rawCurrent      = raw.revision ?? latestFromList ?? raw.currentRevision ?? task.currentRevision ?? task.revision ?? null,
          payload         = rawCurrent?.payload ?? latestFromList?.payload ?? raw.requestPublish ?? task.requestPublish ?? raw.payload ?? null,
          rawPub          = raw.publication ?? task.publication ?? task.publicationState ?? raw.publicationState ?? {},
          textAsRequested = rawPub.textAsRequested ?? payload?.text ?? '';

    return {
        requestId,
        requester,
        revisions,
        currentRevision: rawCurrent
            ? {
                ...rawCurrent,
                revisionNumber: rawCurrent.revisionNumber ?? revisions.length ?? 1,
                revisionDigest: rawCurrent.revisionDigest ?? (payload ? computePublishRevisionDigest(payload) : null),
                payload       : payload ?? {},
                approval      : rawCurrent.approval ?? task.revision?.approval ?? raw.approval ?? null,
                attestation   : rawCurrent.attestation ?? task.revision?.attestation ?? raw.attestation ?? payload?.attestation ?? null,
                releaseState  : rawCurrent.releaseState ?? raw.releaseState ?? null
            }
            : null,
        publication: {
            state          : rawPub.state ?? PUBLICATION_STATES.queued,
            attemptId      : rawPub.attemptId ?? rawPub.reservation?.attemptId ?? null,
            reservedAt     : rawPub.reservation?.reservedAt ?? rawPub.reservedAt ?? null,
            revisionNumber : rawPub.currentRevisionNumber ?? rawPub.revisionNumber ?? rawCurrent?.revisionNumber ?? 1,
            revisionDigest : rawPub.currentRevisionDigest ?? rawPub.revisionDigest ?? rawPub.reservation?.revisionDigest ?? rawCurrent?.revisionDigest ?? null,
            reservation    : rawPub.reservation ?? null,
            providerId     : rawPub.providerId ?? null,
            readback       : rawPub.readback ?? null,
            readbackAt     : rawPub.readbackAt ?? null,
            textAsRequested,
            textAsPublished: rawPub.textAsPublished ?? null,
            refusalReason  : rawPub.refusalReason ?? rawPub.reason ?? null
        }
    };
}

/**
 * @summary Resolves `{channel, account, requestId}` for a published `providerId` from the durable
 * `MailboxService` store when the in-memory `publishedByProviderId` cache does not hold it.
 * @param {Object} mailbox
 * @param {String} providerId
 * @returns {Promise<{channel: String, account: String, requestId: String}|null>}
 */
async function findPublishedRecordByProviderId(mailbox, providerId) {
    if (!mailbox || !providerId) {
        return null;
    }

    const targetProviderId = String(providerId);
    const matchRaw         = raw => {
        const norm = normalizeRequestRecord(raw);
        if (
            norm &&
            String(norm.publication?.providerId ?? '') === targetProviderId &&
            norm.currentRevision?.payload?.channel &&
            norm.currentRevision?.payload?.account
        ) {
            return {
                channel  : norm.currentRevision.payload.channel,
                account  : norm.currentRevision.payload.account,
                requestId: norm.requestId
            };
        }
        return null;
    };

    if (mailbox.store instanceof Map) {
        for (const raw of mailbox.store.values()) {
            const matched = matchRaw(raw);
            if (matched) return matched;
        }
    }

    const listFn = typeof mailbox.observeMessages === 'function'
        ? mailbox.observeMessages.bind(mailbox)
        : (typeof mailbox.listMessages === 'function' ? mailbox.listMessages.bind(mailbox) : null);

    if (listFn) {
        try {
            const page = await listFn({limit: 100}),
                  rows = Array.isArray(page)
                      ? page
                      : (Array.isArray(page?.messages) ? page.messages : (Array.isArray(page?.rows) ? page.rows : []));

            for (const row of rows) {
                const direct = matchRaw(row);
                if (direct) return direct;

                const msgId = row?.messageId ?? row?.id ?? null;
                if (msgId && typeof mailbox.getMessage === 'function') {
                    const full    = await readMailboxMessage(mailbox, msgId),
                          matched = matchRaw(full);
                    if (matched) return matched;
                }
            }
        } catch {
            // Fall through if listing is unavailable
        }
    }

    return null;
}

/**
 * @summary Builds a coherent admitted-family resolver for outbound content publication checks.
 * Both `resolvePair(requester, reviewer)` and single-identity calls read a fresh qualified
 * tenant family roster observation (`{state, roster}`), never falling back to static
 * host-family labels, mutable logins, or flat graph properties.
 * @param {Object} [options={}]
 * @param {Function} [options.readFamilySource] Returns a qualified tenant family roster observation.
 * @param {Function} [options.now] Clock function returning epoch milliseconds.
 * @returns {Function} `(identityId, {observedAt}?) => Promise<String|null>` with `.resolvePair(a, b, {observedAt}?)`.
 */
export function createAdmittedPublishFamilyResolver({
    readFamilySource = () => ({state: 'unavailable', code: 'family-source-uninitialized'}),
    now              = () => Date.now()
} = {}) {
    const acquireResolver = async observedAt => {
        const at     = observedAt ?? now();
        let   source = {state: 'unavailable', code: 'family-source-uninitialized'};
        if (typeof readFamilySource === 'function') {
            try {
                source = await readFamilySource();
            } catch (error) {
                source = {state: 'unavailable', code: typeof error?.code === 'string' && error.code ? error.code : 'family-source-unavailable'};
            }
        }
        return createTenantFamilyResolver({source, observedAt: at});
    };

    const resolveIdentityFamily = async (identityId, {observedAt} = {}) => {
        const result = (await acquireResolver(observedAt)).classifyIdentity(identityId);
        return result.classified ? result.family : null;
    };

    resolveIdentityFamily.resolvePair = async (requester, reviewerFrom, {observedAt} = {}) =>
        (await acquireResolver(observedAt)).classifyPair(requester, reviewerFrom);

    return resolveIdentityFamily;
}

/**
 * @summary Verifies that a `requestPublish` revision satisfies the publish-time switch state for
 * `(peer, channel)` and that any attached approval or cross-family attestation matches `revisionDigest`.
 * @param {Object}        params
 * @param {String}        params.switchState
 * @param {Object}        params.currentRevision
 * @param {String}        params.revisionDigest
 * @param {String}        params.requester
 * @param {Object}        params.mailbox
 * @param {Function}      params.resolveIdentityFamily
 * @param {Function|null} [params.readFamilySource=null]
 * @param {Number}        [params.nowMs=Date.now()]
 * @returns {Promise<{ok: Boolean, code?: String, reason?: String}>}
 */
async function evaluateSwitchAndApproval({
    switchState,
    currentRevision,
    revisionDigest,
    requester,
    mailbox,
    resolveIdentityFamily,
    readFamilySource = null,
    nowMs            = Date.now()
}) {
    if (!isValidSwitchState(switchState)) {
        return refuse(REFUSAL_CODES.switch, `unknown or disabled publish switch state '${String(switchState)}'`);
    }

    const approval     = currentRevision.approval ?? null,
          attestation  = currentRevision.attestation ?? currentRevision.payload?.attestation ?? null,
          releaseState = currentRevision.releaseState ?? null;

    // 1. If an explicit approval record is present on the revision, both its revisionDigest and
    //    its revisionNumber MUST match the current revision.
    if (approval !== null && approval !== undefined) {
        const approvedDigest = approval.revisionDigest ?? null,
              approvedNumber = approval.revisionNumber ?? null;

        if (approvedDigest !== revisionDigest || approvedNumber !== currentRevision.revisionNumber) {
            return refuse(REFUSAL_CODES.digest, `approval {revisionNumber: ${String(approvedNumber)}, revisionDigest: '${String(approvedDigest)}'} does not match requested revision ${currentRevision.revisionNumber} digest '${revisionDigest}'`);
        }
    }

    // 2. If the queued request recorded a required releaseState and the switch read at publish
    //    time was downgraded below that releaseState without an explicit operator approval for this
    //    digest, refuse with `refused: switch`.
    if (isValidSwitchState(releaseState)) {
        if (SWITCH_STATE_RANK[switchState] < SWITCH_STATE_RANK[releaseState] && !approval) {
            return refuse(REFUSAL_CODES.switch, `switch for ${requester ?? 'peer'} × ${currentRevision.payload?.channel ?? 'channel'} is '${switchState}' at publish time, below queued release state '${releaseState}'`);
        }
    }

    // 3. Evaluate per-switch-state release requirements at publish time:
    if (switchState === SWITCH_STATES.approveEach || switchState === SWITCH_STATES.approveBatch) {
        if (!approval) {
            return refuse(REFUSAL_CODES.switch, `switch state '${switchState}' at publish time requires explicit operator approval bound to revision digest '${revisionDigest}'`);
        }
        return {ok: true};
    }

    if (switchState === SWITCH_STATES.autoApproveAttested) {
        if (approval) {
            return {ok: true};
        }

        if (!attestation || typeof attestation !== 'object') {
            return refuse(REFUSAL_CODES.switch, `switch state '${switchState}' at publish time requires operator approval or a verified cross-family review attestation`);
        }

        const reviewerMessageId = attestation.reviewerMessageId ?? attestation.messageId ?? null,
              attestedDigest    = attestation.revisionDigest ?? null,
              attestedNumber    = attestation.revisionNumber ?? currentRevision.revisionNumber;

        if (attestedDigest !== revisionDigest || attestedNumber !== currentRevision.revisionNumber) {
            return refuse(REFUSAL_CODES.digest, `attestation digest '${String(attestedDigest)}' does not match revision digest '${revisionDigest}'`);
        }

        const failAttestation = reason => refuse(REFUSAL_CODES.attestation, reason);

        if (!reviewerMessageId || typeof mailbox?.getMessage !== 'function') {
            return failAttestation(`reviewerMessageId '${String(reviewerMessageId)}' could not be verified from the mailbox store`);
        }

        const reviewMsg = await readMailboxMessage(mailbox, reviewerMessageId);
        if (!reviewMsg || typeof reviewMsg !== 'object') {
            return failAttestation(`cited review message '${reviewerMessageId}' does not exist in the mailbox store`);
        }

        const reviewerFrom = reviewMsg.from ?? null;
        if (!reviewerFrom || reviewerFrom === requester) {
            return failAttestation(`reviewer identity '${String(reviewerFrom)}' must be a distinct peer seat from '${String(requester)}'`);
        }

        const pairResolver = typeof resolveIdentityFamily?.resolvePair === 'function'
            ? resolveIdentityFamily
            : typeof readFamilySource === 'function'
                ? createAdmittedPublishFamilyResolver({readFamilySource, now: () => nowMs})
                : null;

        let requesterFamily, reviewerFamily, distinct;
        if (pairResolver) {
            const pair = await pairResolver.resolvePair(requester, reviewerFrom, {observedAt: nowMs});
            if (pair.sourceState !== 'available') {
                return failAttestation(`admitted family source is unavailable (${pair.code})`);
            }
            if (!pair.first?.classified || !pair.second?.classified) {
                return failAttestation(`cannot verify cross-family independence between '${requester}' (${pair.first?.state ?? 'unavailable'}/${pair.first?.code ?? 'unknown'}) and '${reviewerFrom}' (${pair.second?.state ?? 'unavailable'}/${pair.second?.code ?? 'unknown'})`);
            }
            requesterFamily = pair.first.family;
            reviewerFamily  = pair.second.family;
            distinct        = Boolean(pair.distinct);
        } else {
            requesterFamily = await resolveIdentityFamily(requester);
            reviewerFamily  = await resolveIdentityFamily(reviewerFrom);
            distinct        = Boolean(requesterFamily && reviewerFamily && requesterFamily !== reviewerFamily);
        }

        if (!distinct) {
            return failAttestation(`reviewer family '${String(reviewerFamily)}' is not a distinct model family from '${String(requesterFamily)}'`);
        }

        // Accept attestation ONLY through the review message's structured `revisionDigest`
        // (as bound by `MailboxService#attestPublishRevision`), never via substring matching on body text.
        const msgDigest = reviewMsg.revisionDigest ?? reviewMsg.attestedRevisionDigest ?? null;

        if (msgDigest !== revisionDigest) {
            return failAttestation(`review message '${reviewerMessageId}' does not carry a structured revisionDigest matching '${revisionDigest}'`);
        }

        return {ok: true};
    }

    if (switchState === SWITCH_STATES.autoApprove) {
        return {ok: true};
    }

    return refuse(REFUSAL_CODES.switch, `unknown or disabled publish switch state '${String(switchState)}'`);
}

/**
 * @summary Verifies that a `link-reply` target belongs to the publishing account, returning the
 * resolved provider post id or `null` when ownership cannot be proven.
 * @param {Object} mailbox
 * @param {Object} platform
 * @param {Object} payload
 * @returns {Promise<String|null>}
 */
async function verifyLinkReplyTarget(mailbox, platform, payload) {
    const targetRef = payload.inReplyTo;
    if (typeof targetRef !== 'string' || !targetRef) {
        return null;
    }
    if (targetRef.startsWith('MESSAGE:')) {
        const parent = normalizeRequestRecord(await readMailboxMessage(mailbox, targetRef));
        if (parent?.publication.state === PUBLICATION_STATES.published && parent.publication.providerId
            && parent.currentRevision?.payload?.account === payload.account
            && parent.currentRevision?.payload?.channel === payload.channel) {
            return parent.publication.providerId;
        }
        return null;
    }
    if (typeof platform?.verifyOwnedPost === 'function') {
        const verified = await platform.verifyOwnedPost({channel: payload.channel, account: payload.account, providerId: targetRef});
        return verified === true ? targetRef : null;
    }
    return null;
}

/**
 * @summary Verifies that every media attachment descriptor `{uri, sha256, mimeType}` resolves via
 * `mediaReader` to bytes whose recomputed SHA-256 hex digest equals `descriptor.sha256`, returning
 * the verified byte buffers (`{bytes, sha256, mimeType}`) rather than the URIs so the platform
 * upload consumes the exact bytes that were hashed.
 * @param {Array<Object>} media
 * @param {Function|null} mediaReader `(uri) => Promise<Buffer|Uint8Array|String>`
 * @returns {Promise<{ok: Boolean, verifiedMedia?: Array<{bytes: Buffer, sha256: String, mimeType: String}>, code?: String, reason?: String}>}
 */
async function verifyMediaAttachments(media = [], mediaReader = null) {
    if (!Array.isArray(media) || media.length === 0) {
        return {ok: true, verifiedMedia: []};
    }

    const failDigest = reason => refuse(REFUSAL_CODES.digest, reason);
    if (typeof mediaReader !== 'function') {
        return failDigest('mediaReader is required to verify media byte digests before upload');
    }

    const verifiedMedia = [];

    for (const descriptor of media) {
        const uri            = descriptor?.uri,
              expectedSha256 = typeof descriptor?.sha256 === 'string' ? descriptor.sha256.toLowerCase() : '',
              mimeType       = descriptor?.mimeType;

        if (!uri || !/^[0-9a-f]{64}$/.test(expectedSha256) || !mimeType) {
            return failDigest('media descriptor requires {uri, sha256, mimeType}');
        }

        let bytes;
        try {
            bytes = await mediaReader(uri);
        } catch {
            return failDigest(`media bytes at '${uri}' could not be read for digest verification`);
        }

        if (bytes === null || bytes === undefined) {
            return failDigest(`mediaReader returned no bytes for '${uri}'`);
        }

        const buffer       = Buffer.from(bytes),
              actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');

        if (actualSha256 !== expectedSha256) {
            return failDigest(`media byte digest '${actualSha256}' for '${uri}' does not match approved sha256 '${expectedSha256}'`);
        }

        verifiedMedia.push({bytes: buffer, sha256: expectedSha256, mimeType});
    }

    return {ok: true, verifiedMedia};
}

/**
 * @summary Normalizes platform metric numbers (including X API v2 `*_count` field names) so that
 * any absent, `null`, `undefined`, or non-finite metric is reported as `'unknown'`, never `0`.
 * @param {Object} rawMetrics
 * @param {String} channel
 * @returns {Object}
 */
export function normalizeOwnedMetrics(rawMetrics = {}, channel = PUBLISH_CHANNELS.x) {
    const keys     = CHANNEL_METRIC_KEYS[channel] ?? CHANNEL_METRIC_KEYS.x,
          toMetric = value => (typeof value === 'number' && Number.isFinite(value)) ? value : 'unknown',
          merged   = {
              ...rawMetrics?.public_metrics,
              ...rawMetrics?.non_public_metrics,
              ...rawMetrics?.statistics,
              ...rawMetrics?.metrics,
              ...rawMetrics
          },
          normalized = {};

    for (const key of keys) {
        const candidates = (channel === PUBLISH_CHANNELS.x && X_METRIC_FIELD_ALIASES[key]) || [key],
              matchKey   = candidates.find(candidateKey => merged[candidateKey] !== undefined);
        normalized[key] = toMetric(matchKey !== undefined ? merged[matchKey] : undefined);
    }

    for (const [key, value] of Object.entries(merged)) {
        if (!METRIC_META_KEYS.has(key) && !X_RAW_COUNT_ALIAS_KEYS.has(key) && !SECRET_KEY_PATTERN.test(key) && !Object.hasOwn(normalized, key)) {
            normalized[key] = toMetric(value);
        }
    }

    return normalized;
}

/**
 * @summary Creates a Fleet publish executor instance with injected seams (`mailbox`, `custody`,
 * `switchStore`, `platform`, `mediaReader`, `resolveIdentityFamily`, `logger`, `now`, `mintAttemptId`).
 * @param {Object}   [config={}]
 * @param {Object}   [config.mailbox]
 * @param {Object}   [config.custody]
 * @param {Object}   [config.switchStore]
 * @param {Object}   [config.platform]
 * @param {Function} [config.mediaReader]
 * @param {Function} [config.resolveIdentityFamily]
 * @param {Object}   [config.logger]
 * @param {Function} [config.now]
 * @param {Function} [config.mintAttemptId]
 * @returns {{publish: Function, readMetrics: Function, reply: Function, approveRevision: Function, attestRevision: Function}}
 */
export function createPublishExecutor(config = {}) {
    const now           = config.now ?? (() => Date.now()),
          mintAttemptId = config.mintAttemptId ?? (() => `attempt-${crypto.randomUUID()}`),
          custody       = config.custody ?? createFleetCustodyStore({
              custodyDir : config.custodyDir ?? null,
              credentials: config.credentials ?? null,
              fetch      : config.fetch,
              now
          }),
          defaultSwitchStore = config.switchStore ?? (
              (config.custodyDir || config.switches)
                  ? createPublishSwitchStore({
                      custodyDir: config.custodyDir ?? null,
                      switches  : config.switches ?? null,
                      now
                  })
                  : null
          ),
          defaultPlatform = config.platform ?? createSocialPlatformClient({
              fetch: config.fetch,
              custody,
              now
          }),
          logger                = config.logger ?? null,
          publishedByProviderId = new Map();

    function safeLog(level, event, details = {}, secrets = []) {
        if (logger && typeof logger[level] === 'function') {
            logger[level](scrubSecrets({event, ...details}, secrets));
        }
    }

    /**
     * @summary Caches `{channel, account, requestId}` under `providerId` when all identifying fields are present.
     * @param {String|null|undefined} providerId
     * @param {Object|null|undefined} record
     */
    function rememberPublished(providerId, record) {
        if (providerId && record?.channel && record?.account) {
            publishedByProviderId.set(String(providerId), {channel: record.channel, account: record.account, requestId: record.requestId});
        }
    }

    /**
     * @summary Invokes a required single-writer `MailboxService` verb with `{taskId, messageId, ...fields}`.
     * @param {String} verb
     * @param {String} requestId
     * @param {Object} fields
     * @param {Object} [options={}]
     * @returns {Promise<Object>}
     */
    function invokeMailboxVerb(verb, requestId, fields, options = {}) {
        const mailbox = options.mailbox ?? config.mailbox;
        if (typeof mailbox?.[verb] !== 'function') {
            throw new Error(`mailbox.${verb} is required`);
        }
        return mailbox[verb]({taskId: requestId, messageId: requestId, ...fields});
    }

    /**
     * @summary Resolves the publish-time switch state for `(peer, channel)`. Defaults to `'approve each'`.
     * Never falls back to a channel-only key so one channel entry cannot govern every peer.
     * @param {Object} SwitchStoreSeam
     * @param {String} peer
     * @param {String} channel
     * @returns {Promise<String>}
     */
    async function readSwitchAtPublishTime(SwitchStoreSeam, peer, channel) {
        if (!SwitchStoreSeam || !peer || !channel) return SWITCH_STATES.approveEach;
        const fn = typeof SwitchStoreSeam === 'function'
            ? SwitchStoreSeam
            : (typeof SwitchStoreSeam.getSwitchState === 'function' ? SwitchStoreSeam.getSwitchState : SwitchStoreSeam.read);
        if (typeof fn === 'function') {
            return (await fn.call(fn === SwitchStoreSeam ? undefined : SwitchStoreSeam, {peer, channel})) ?? SWITCH_STATES.approveEach;
        }
        const compositeKey = `${peer}:${channel}`;
        if (Object.hasOwn(SwitchStoreSeam, compositeKey)) return SwitchStoreSeam[compositeKey];
        if (SwitchStoreSeam[peer] && typeof SwitchStoreSeam[peer] === 'object' && Object.hasOwn(SwitchStoreSeam[peer], channel)) {
            return SwitchStoreSeam[peer][channel];
        }
        return SWITCH_STATES.approveEach;
    }

    /**
     * @summary Reconciles an interrupted `publishing` attempt against the target account's recent
     * posts created at or after the reservation's `reservedAt`. Adopts the post as `published` on a
     * single positive match without issuing a second write; transitions to `unresolved` when zero
     * or multiple candidates match.
     */
    async function reconcilePublishingAttempt({request, requestedDigest, mailbox, custodySeam, platform, nowMs}) {
        const {requestId, currentRevision, publication} = request,
              reservedDigest                            = publication.revisionDigest ?? currentRevision?.revisionDigest,
              attemptId                                 = publication.attemptId ?? publication.reservation?.attemptId ?? 'attempt-reconcile',
              reservedAtIso                             = publication.reservedAt ?? publication.reservation?.reservedAt ?? null,
              reservedAtMs                              = parseEpochMs(reservedAtIso),
              targetRevision                            = request.revisions.find(rev => rev.revisionDigest === reservedDigest) ?? currentRevision,
              payload                                   = targetRevision?.payload ?? {},
              channel                                   = payload.channel,
              account                                   = payload.account,
              transitionContext                         = {
                  requestId,
                  revisionNumber : targetRevision?.revisionNumber ?? 1,
                  revisionDigest : reservedDigest,
                  textAsRequested: publication.textAsRequested
              };

        if (requestedDigest && reservedDigest && requestedDigest !== reservedDigest) {
            return refusalResponse(
                REFUSAL_CODES.publishingInFlight,
                `attempt '${attemptId}' for digest '${reservedDigest}' is in flight and must be reconciled before '${requestedDigest}'`,
                {state: PUBLICATION_STATES.publishing, requestId, attemptId, revisionDigest: reservedDigest},
                true
            );
        }

        const cred    = await custodySeam.readCredential({channel, account, nowMs}),
              secrets = cred.token ? [cred.token] : [];

        const markUnresolved = async detail => {
            const safeReason = scrubSecrets(`${REFUSAL_CODES.unresolved} — ${detail}`, secrets);
            await transitionPublishRequest(mailbox, transitionContext, PUBLICATION_STATES.unresolved, {attemptId, refusalReason: safeReason});
            safeLog('warn', 'publish.reconcile.unresolved', {requestId, attemptId, revisionDigest: reservedDigest, reason: safeReason}, secrets);
            return refusalResponse(REFUSAL_CODES.unresolved, safeReason, {
                state         : PUBLICATION_STATES.unresolved,
                reconciled    : false,
                requestId,
                attemptId,
                revisionDigest: reservedDigest
            });
        };

        if (!Number.isFinite(reservedAtMs)) {
            return markUnresolved(`publishing reservation for '${requestId}' carries no valid reservedAt timestamp to bound reconciliation`);
        }
        if (!cred.ok) {
            return markUnresolved(`post-crash reconciliation could not read custody credential (${cred.reason})`);
        }
        if (typeof platform?.listRecentPosts !== 'function') {
            return markUnresolved(`platform recent-posts reader is unavailable; cannot prove whether attempt '${attemptId}' landed`);
        }

        let recentResult;
        try {
            recentResult = await platform.listRecentPosts({channel, account, token: cred.token, limit: RECONCILE_RECENT_POSTS_LIMIT});
        } catch (error) {
            return markUnresolved(`recent-posts reconciliation read failed: ${scrubSecrets(error, secrets)}`);
        }

        const posts = Array.isArray(recentResult)
            ? recentResult
            : (Array.isArray(recentResult?.posts) ? recentResult.posts : (Array.isArray(recentResult?.data) ? recentResult.data : null));

        if (!posts) {
            return markUnresolved('recent-posts reconciliation returned no list');
        }

        // Adopt only a post created at or after the reservation's `reservedAt`, and treat
        // zero or several candidates as `unresolved`.
        const candidates = posts.filter(post => {
            const createdMs = parseEpochMs(post?.createdAt ?? post?.created_at ?? post?.publishedAt ?? null);
            if (!Number.isFinite(createdMs) || createdMs < reservedAtMs) {
                return false;
            }
            return (post?.attemptId && post.attemptId === attemptId)
                || (post?.revisionDigest && post.revisionDigest === reservedDigest)
                || (typeof post?.text === 'string' && matchesRequestedPublishText(post.text, payload.text));
        });

        if (candidates.length === 0) {
            return markUnresolved(`attempt '${attemptId}' not found in recent posts created at or after ${reservedAtIso} (${posts.length} inspected); negative search does not prove absence`);
        }
        if (candidates.length > 1) {
            return markUnresolved(`ambiguous reconciliation: ${candidates.length} candidate posts created at or after ${reservedAtIso} matched attempt '${attemptId}'`);
        }

        const [match]         = candidates,
              providerId      = String(match.providerId ?? match.id),
              readbackAt      = new Date(nowMs).toISOString(),
              textAsPublished = typeof match.text === 'string' ? match.text : payload.text;

        const transitioned = await transitionPublishRequest(mailbox, transitionContext, PUBLICATION_STATES.published, {
            attemptId,
            providerId,
            readback: {providerId, text: textAsPublished, readbackAt, reconciled: true},
            readbackAt,
            textAsPublished
        });

        if (!transitioned.ok) {
            return markUnresolved(`reconciliation could not record published state: ${transitioned.reason}`);
        }

        rememberPublished(providerId, {channel, account, requestId});
        safeLog('info', 'publish.reconcile.adopted', {requestId, attemptId, revisionDigest: reservedDigest, providerId}, secrets);

        return buildPublishedResponse(transitionContext, {noop: false, reconciled: true, attemptId, providerId, readbackAt, textAsPublished});
    }

    return {
        /**
         * @summary Delegates operator approval of a `requestPublish` revision to `MailboxService#approvePublishRevision`.
         * @param {String} requestId
         * @param {String} revisionDigest
         * @param {Object} [options={}]
         * @returns {Promise<Object>}
         */
        async approveRevision(requestId, revisionDigest, options = {}) {
            return invokeMailboxVerb('approvePublishRevision', requestId, {revisionDigest, revisionNumber: options.revisionNumber}, options);
        },

        /**
         * @summary Delegates cross-family review attestation of a `requestPublish` revision to `MailboxService#attestPublishRevision`.
         * @param {String} requestId
         * @param {Object} attestation
         * @param {Object} [options={}]
         * @returns {Promise<Object>}
         */
        async attestRevision(requestId, attestation = {}, options = {}) {
            return invokeMailboxVerb('attestPublishRevision', requestId, {
                reviewerMessageId: attestation.reviewerMessageId,
                revisionDigest   : attestation.revisionDigest,
                attestation
            }, options);
        },

        /**
         * @summary Publishes an approved `requestPublish` revision at most once under Fleet custody.
         * @param {String} requestId      Canonical mailbox `MESSAGE:<uuid>` request id.
         * @param {String} revisionDigest Expected lowercase hex SHA-256 revision digest.
         * @param {Object} [callOptions={}]
         * @returns {Promise<Object>}
         */
        async publish(requestId, revisionDigest, callOptions = {}) {
            const mailbox               = callOptions.mailbox ?? config.mailbox,
                  custodySeam           = callOptions.custody ?? custody,
                  switchStore           = callOptions.switchStore ?? defaultSwitchStore,
                  platform              = callOptions.platform ?? defaultPlatform,
                  mediaReader           = callOptions.mediaReader ?? config.mediaReader,
                  readFamilySource      = callOptions.readFamilySource ?? config.readFamilySource ?? null,
                  nowMs                 = (callOptions.now ?? now)(),
                  resolveIdentityFamily = callOptions.resolveIdentityFamily
                      ?? config.resolveIdentityFamily
                      ?? createAdmittedPublishFamilyResolver({
                          ...(typeof readFamilySource === 'function' ? {readFamilySource} : {}),
                          now: () => nowMs
                      });

            if (typeof requestId !== 'string' || !requestId.startsWith('MESSAGE:')) {
                return refusalResponse(REFUSAL_CODES.notFound, "requestId must be a canonical 'MESSAGE:<uuid>' identifier", {state: PUBLICATION_STATES.refused}, true);
            }

            const request = normalizeRequestRecord(await readMailboxMessage(mailbox, requestId));
            if (!request || !request.currentRevision) {
                return refusalResponse(REFUSAL_CODES.notFound, `publish request '${requestId}' was not found`, {state: PUBLICATION_STATES.refused, requestId}, true);
            }

            const {currentRevision, publication, requester} = request,
                  currentState                              = publication.state;

            // Per-state dispatch table — explicit handling for every publication state:
            // 1. `published`: idempotent no-op for the same revisionDigest; refuse a different digest.
            if (currentState === PUBLICATION_STATES.published) {
                rememberPublished(publication.providerId, {...currentRevision?.payload, requestId});

                if (publication.revisionDigest === revisionDigest) {
                    return buildPublishedResponse({requestId, ...publication}, {
                        noop           : true,
                        attemptId      : publication.attemptId,
                        providerId     : publication.providerId,
                        readbackAt     : publication.readbackAt,
                        textAsPublished: publication.textAsPublished
                    });
                }

                return refusalResponse(
                    REFUSAL_CODES.alreadyPublished,
                    `request '${requestId}' is already published at digest '${publication.revisionDigest}' (providerId '${publication.providerId}')`,
                    {state: PUBLICATION_STATES.published, requestId, providerId: publication.providerId, revisionDigest: publication.revisionDigest},
                    true
                );
            }

            // 2. `unresolved`: terminal ambiguity until explicit operator resolution; never bypassed.
            if (currentState === PUBLICATION_STATES.unresolved) {
                return refusalResponse(
                    REFUSAL_CODES.unresolved,
                    publication.refusalReason || `${REFUSAL_CODES.unresolved} — request '${requestId}' holds an unresolved attempt '${publication.attemptId}' and requires operator reconciliation`,
                    {state: PUBLICATION_STATES.unresolved, requestId, attemptId: publication.attemptId, revisionDigest: publication.revisionDigest}
                );
            }

            // 3. `publishing`: an earlier attempt reserved `publishing` and did not settle; reconcile against recent posts.
            if (currentState === PUBLICATION_STATES.publishing) {
                return reconcilePublishingAttempt({request, requestedDigest: revisionDigest, mailbox, custodySeam, platform, nowMs});
            }

            // 4. `refused`: remains refused unless re-queued or revised.
            if (currentState === PUBLICATION_STATES.refused) {
                return refusalResponse(
                    publication.refusalReason ?? REFUSAL_CODES.digest,
                    publication.refusalReason ?? 'request is in refused state',
                    {state: PUBLICATION_STATES.refused, requestId, revisionDigest: publication.revisionDigest}
                );
            }

            // 5. `queued`: run pre-dispatch gates before reserving `publishing`.
            const payload        = currentRevision.payload ?? {},
                  computedDigest = computePublishRevisionDigest(payload);

            // Gate 5a: If the caller's revisionDigest argument does not match the current
            // revision's digest (e.g. a duplicate click from a pre-Edit card), refuse the call
            // WITHOUT writing `refused` to the valid stored request.
            if (!revisionDigest || revisionDigest !== currentRevision.revisionDigest) {
                return refusalResponse(
                    REFUSAL_CODES.digest,
                    `requested digest '${String(revisionDigest)}' does not match current revision digest '${currentRevision.revisionDigest}'`,
                    {state: PUBLICATION_STATES.refused, publicationState: currentState, requestId, revisionDigest: currentRevision.revisionDigest},
                    true
                );
            }

            const transitionContext = {
                requestId,
                revisionNumber : currentRevision.revisionNumber,
                revisionDigest : currentRevision.revisionDigest,
                textAsRequested: publication.textAsRequested
            };

            /**
             * @summary Transitions the request to `refused` in `MailboxService` and returns the
             * matching refusal response payload with verbatim key ordering.
             * @param {String} code
             * @param {String} reason
             * @param {Object} [extra={}]
             * @returns {Promise<Object>}
             */
            const refuseAndRecord = async (code, reason, extra = {}) => {
                const {primarySource, ...rest} = extra;
                await transitionPublishRequest(mailbox, transitionContext, PUBLICATION_STATES.refused, {
                    ...(rest.attemptId !== undefined ? {attemptId: rest.attemptId} : {}),
                    refusalReason: reason
                });
                return refusalResponse(code, reason, {
                    state: PUBLICATION_STATES.refused,
                    ...(primarySource !== undefined ? {primarySource} : {}),
                    requestId,
                    ...rest
                });
            };

            if (currentRevision.revisionDigest !== computedDigest) {
                return refuseAndRecord(
                    REFUSAL_CODES.digest,
                    `${REFUSAL_CODES.digest} — stored revision digest '${currentRevision.revisionDigest}' does not match canonical payload digest '${computedDigest}'`,
                    {revisionDigest: currentRevision.revisionDigest}
                );
            }

            // Gate 5b: Closed channel check.
            if (!Object.values(PUBLISH_CHANNELS).includes(payload.channel)) {
                return refuseAndRecord(REFUSAL_CODES.channel, `${REFUSAL_CODES.channel} — unsupported publish channel '${String(payload.channel)}'`);
            }

            // Gate 5b.1: Optional dated-publication (`scheduledFor`) syntax & pre-schedule hold.
            const schedule = parsePublishSchedule(payload.scheduledFor);
            if (schedule && !schedule.ok) {
                return refuseAndRecord(REFUSAL_CODES.scheduledFor, `${REFUSAL_CODES.scheduledFor} — ${schedule.reason}`);
            }

            if (schedule && nowMs < schedule.earliestReleaseMs) {
                return refusalResponse(
                    REFUSAL_CODES.scheduleNotReached,
                    `request '${requestId}' is scheduled for '${schedule.scheduledFor}' (earliest release ${schedule.earliestReleaseIso}); holding in queued state at ${new Date(nowMs).toISOString()}`,
                    {
                        state            : PUBLICATION_STATES.queued,
                        publicationState : PUBLICATION_STATES.queued,
                        requestId,
                        revisionDigest,
                        scheduledFor     : schedule.scheduledFor,
                        earliestReleaseAt: schedule.earliestReleaseIso
                    },
                    true
                );
            }

            // Gate 5c: Dispatch-time reply-classification check.
            if (payload.format === PUBLISH_FORMATS.reply || (payload.format === PUBLISH_FORMATS.post && payload.inReplyTo != null)) {
                return refuseAndRecord(
                    REFUSAL_CODES.replyClassificationUnresolved,
                    `${REFUSAL_CODES.replyClassificationUnresolved} — third-party API replies are disabled until verified against ${REPLY_CLASSIFICATION_PRIMARY_SOURCE}`,
                    {primarySource: REPLY_CLASSIFICATION_PRIMARY_SOURCE}
                );
            }

            let resolvedInReplyToProviderId = null;
            if (payload.format === PUBLISH_FORMATS.linkReply) {
                resolvedInReplyToProviderId = await verifyLinkReplyTarget(mailbox, platform, payload);
                if (!resolvedInReplyToProviderId) {
                    return refuseAndRecord(
                        REFUSAL_CODES.replyClassificationUnresolved,
                        `${REFUSAL_CODES.replyClassificationUnresolved} — link-reply target '${String(payload.inReplyTo)}' is not proven to belong to publishing account '${payload.account}'; third-party replies are disabled pending ${REPLY_CLASSIFICATION_PRIMARY_SOURCE}`,
                        {primarySource: REPLY_CLASSIFICATION_PRIMARY_SOURCE}
                    );
                }
            }

            // Gate 5d: Read the `(peer, channel)` switch at publish time and verify approval/attestation.
            const switchState = await readSwitchAtPublishTime(switchStore, requester, payload.channel),
                  switchCheck = await evaluateSwitchAndApproval({switchState, currentRevision, revisionDigest, requester, mailbox, resolveIdentityFamily, readFamilySource, nowMs});

            if (!switchCheck.ok) {
                return refuseAndRecord(switchCheck.code, switchCheck.reason);
            }

            // Gate 5d.1: Defense-in-depth D-1 18:00 Europe/Berlin lock check for dated revisions
            // released without an explicit human operator approval on the current revision.
            if (schedule && !currentRevision.approval) {
                const createdAtMs   = parseEpochMs(currentRevision.createdAt),
                      attestedAtRaw = currentRevision.attestation?.attestedAt ?? currentRevision.attestation?.timestamp ?? null,
                      attestedAtMs  = parseEpochMs(attestedAtRaw),
                      lateRevision  = Number.isFinite(createdAtMs) && createdAtMs > schedule.lockCutoffMs,
                      lateAttest    = Number.isFinite(attestedAtMs) && attestedAtMs > schedule.lockCutoffMs;

                if (lateRevision || lateAttest) {
                    const lateDetail = lateRevision
                        ? `revision ${currentRevision.revisionNumber} createdAt '${currentRevision.createdAt}'`
                        : `cross-family attestation '${attestedAtRaw}'`;
                    return refuseAndRecord(
                        REFUSAL_CODES.contentLockWindow,
                        `${REFUSAL_CODES.contentLockWindow} — ${lateDetail} exceeded the D-1 18:00 ${schedule.timeZone} lock cutoff (${schedule.lockCutoffIso}) for scheduledFor '${schedule.scheduledFor}' without explicit human operator approval`,
                        {revisionDigest, scheduledFor: schedule.scheduledFor, lockCutoffAt: schedule.lockCutoffIso}
                    );
                }
            }

            // Gate 5e: Verify immutable media byte digests before upload and pass verified bytes.
            const mediaCheck = await verifyMediaAttachments(payload.media, mediaReader);
            if (!mediaCheck.ok) {
                return refuseAndRecord(mediaCheck.code, mediaCheck.reason);
            }

            // Gate 5f: Load and validate the target account's token from Fleet custody.
            const cred = await custodySeam.readCredential({channel: payload.channel, account: payload.account, nowMs});

            if (!cred.ok) {
                const safeReason = scrubSecrets(cred.reason),
                      refusal    = await refuseAndRecord(REFUSAL_CODES.credential, safeReason);
                safeLog('warn', 'publish.refused.credential', {requestId, channel: payload.channel, account: payload.account, reason: safeReason});
                return refusal;
            }

            const secrets    = [cred.token],
                  attemptId  = mintAttemptId(),
                  reservedAt = new Date(nowMs).toISOString();

            // Gate 5g: Record `publishing` in MailboxService BEFORE dispatching the platform call.
            // Fails closed when the write verb is absent, returns false/undefined, or loses a race.
            const reserved = await transitionPublishRequest(mailbox, transitionContext, PUBLICATION_STATES.publishing, {attemptId, reservedAt});

            if (!reserved.ok) {
                return refusalResponse(
                    reserved.refused ?? REFUSAL_CODES.publishingInFlight,
                    scrubSecrets(reserved.reason ?? 'concurrent publish reservation conflict', secrets),
                    {state: reserved.state ?? PUBLICATION_STATES.refused, requestId}
                );
            }

            safeLog('info', 'publish.publishing.reserved', {
                requestId,
                attemptId,
                revisionNumber: currentRevision.revisionNumber,
                revisionDigest,
                channel       : payload.channel,
                account       : payload.account
            }, secrets);

            // Step 6: Dispatch the platform call under the account's custody credential with verified media bytes.
            let platformResponse;
            try {
                platformResponse = await platform.publishPost({
                    channel  : payload.channel,
                    account  : payload.account,
                    token    : cred.token,
                    text     : payload.text,
                    format   : payload.format,
                    inReplyTo: resolvedInReplyToProviderId,
                    media    : mediaCheck.verifiedMedia,
                    attemptId,
                    revisionDigest
                });
            } catch (error) {
                const safeReason = scrubSecrets(error, secrets);

                if (error?.refused === true) {
                    const code        = error.code || 'refused: platform',
                          refusalText = `${code} — ${safeReason}`,
                          refusal     = await refuseAndRecord(code, refusalText, {attemptId});
                    safeLog('warn', 'publish.refused.platform', {requestId, attemptId, reason: refusalText}, secrets);
                    return refusal;
                }

                // Ambiguous failure / crash between the platform call and the `published` record:
                // leave `publishing` durable in the mailbox so the next run reconciles against
                // recent posts before any retry.
                safeLog('error', 'publish.dispatch.interrupted', {requestId, attemptId, reason: safeReason}, secrets);
                throw new Error(`publish dispatch interrupted after recording publishing for ${requestId} (${attemptId}): ${safeReason}`);
            }

            const providerId = platformResponse?.providerId ?? platformResponse?.id ?? null;
            if (!providerId) {
                safeLog('error', 'publish.dispatch.missing_provider_id', {requestId, attemptId}, secrets);
                throw new Error(`publish dispatch returned no providerId after recording publishing for ${requestId} (${attemptId})`);
            }

            const providerIdStr   = String(providerId),
                  textAsPublished = typeof platformResponse?.readback?.text === 'string'
                      ? platformResponse.readback.text
                      : (typeof platformResponse?.text === 'string' ? platformResponse.text : payload.text),
                  readbackAt      = platformResponse?.readbackAt ?? new Date(nowMs).toISOString(),
                  readback        = platformResponse?.readback ?? {providerId: providerIdStr, text: textAsPublished, readbackAt};

            // Step 7: Record `published` with the provider id and read-back in MailboxService.
            const publishedTransition = await transitionPublishRequest(mailbox, transitionContext, PUBLICATION_STATES.published, {
                attemptId,
                providerId: providerIdStr,
                readback,
                readbackAt,
                textAsPublished
            });

            if (!publishedTransition.ok) {
                const unresolvedReason = `${REFUSAL_CODES.unresolved} — read-back could not transition to published (${publishedTransition.reason})`;
                await transitionPublishRequest(mailbox, transitionContext, PUBLICATION_STATES.unresolved, {
                    attemptId,
                    providerId   : providerIdStr,
                    readbackAt,
                    textAsPublished,
                    refusalReason: unresolvedReason
                });
                return scrubSecrets(refusalResponse(REFUSAL_CODES.unresolved, unresolvedReason, {
                    state          : PUBLICATION_STATES.unresolved,
                    requestId,
                    attemptId,
                    revisionNumber : currentRevision.revisionNumber,
                    revisionDigest,
                    providerId     : providerIdStr,
                    readbackAt,
                    textAsRequested: publication.textAsRequested,
                    textAsPublished
                }), secrets);
            }

            rememberPublished(providerIdStr, {channel: payload.channel, account: payload.account, requestId});

            safeLog('info', 'publish.published', {
                requestId,
                attemptId,
                revisionNumber: currentRevision.revisionNumber,
                revisionDigest,
                providerId    : providerIdStr,
                readbackAt
            }, secrets);

            return scrubSecrets(buildPublishedResponse(transitionContext, {
                noop      : false,
                reconciled: false,
                attemptId,
                providerId: providerIdStr,
                readback,
                readbackAt,
                textAsPublished
            }), secrets);
        },

        /**
         * @summary Reads owned-object metrics (`public_metrics` + `non_public_metrics` on X or page
         * statistics on LinkedIn) with `{source, window, claimClass}`. Any unavailable metric is
         * reported as `'unknown'`, never `0`. Derives `channel` and `account` from the published
         * record (in memory or durably via `MailboxService`) when omitted by the caller.
         * @param {String} providerId
         * @param {Object} [options={}]
         * @returns {Promise<Object>}
         */
        async readMetrics(providerId, options = {}) {
            const mailbox     = options.mailbox ?? config.mailbox,
                  custodySeam = options.custody ?? custody,
                  platform    = options.platform ?? defaultPlatform,
                  nowMs       = (options.now ?? now)();

            if (!providerId || typeof providerId !== 'string') {
                return refusalResponse(REFUSAL_CODES.notFound, 'providerId is required to read owned-object metrics', null, true);
            }

            let derivedRecord = publishedByProviderId.get(providerId) ?? null;
            if ((!derivedRecord?.channel || !derivedRecord?.account) && options.requestId) {
                const norm = normalizeRequestRecord(await readMailboxMessage(mailbox, options.requestId));
                if (norm?.currentRevision?.payload) {
                    derivedRecord = {
                        channel  : norm.currentRevision.payload.channel,
                        account  : norm.currentRevision.payload.account,
                        requestId: options.requestId
                    };
                }
            }
            if (!derivedRecord?.channel || !derivedRecord?.account) {
                const found = await findPublishedRecordByProviderId(mailbox, providerId);
                if (found) {
                    derivedRecord = found;
                    rememberPublished(providerId, found);
                }
            }

            const channel = options.channel ?? derivedRecord?.channel ?? PUBLISH_CHANNELS.x,
                  account = options.account ?? derivedRecord?.account ?? null,
                  cred    = await custodySeam.readCredential({channel, account, nowMs});

            if (!cred.ok) {
                const safeReason = scrubSecrets(cred.reason);
                safeLog('warn', 'readMetrics.refused.credential', {providerId, channel, account, reason: safeReason});
                return refusalResponse(REFUSAL_CODES.credential, safeReason);
            }

            const secrets = [cred.token];
            let raw;
            try {
                raw = await platform.readMetrics({providerId, channel, account, token: cred.token});
            } catch (error) {
                const safeReason = scrubSecrets(error, secrets);
                safeLog('error', 'readMetrics.failed', {providerId, channel, account, reason: safeReason}, secrets);
                return refusalResponse('refused: metrics-unavailable', safeReason);
            }

            const defaults   = CHANNEL_METRIC_DEFAULTS[channel] ?? CHANNEL_METRIC_DEFAULTS[PUBLISH_CHANNELS.x],
                  metrics    = normalizeOwnedMetrics(raw, channel),
                  source     = raw?.source ?? defaults.source,
                  window     = raw?.window ?? defaults.window,
                  claimClass = raw?.claimClass ?? 'owned-object-telemetry';

            safeLog('info', 'readMetrics.ok', {providerId, channel, account, source, window, claimClass}, secrets);

            return scrubSecrets({ok: true, providerId: String(providerId), channel, account, source, window, claimClass, metrics}, secrets);
        },

        /**
         * @summary Present in the executor contract and disabled until X's automation classification
         * for human-approved API replies is settled against the primary rules or written approval.
         * @param {Object} [options={}]
         * @returns {Promise<Object>}
         */
        async reply(options = {}) {
            const reason = `${REFUSAL_CODES.replyClassificationUnresolved} — the reply verb is disabled until verified against the primary source (${REPLY_CLASSIFICATION_PRIMARY_SOURCE}) or written approval from X`;
            safeLog('warn', 'reply.refused.disabled', {primarySource: REPLY_CLASSIFICATION_PRIMARY_SOURCE, target: options?.inReplyTo ?? null});
            return refusalResponse(REFUSAL_CODES.replyClassificationUnresolved, reason, {primarySource: REPLY_CLASSIFICATION_PRIMARY_SOURCE});
        }
    };
}

/**
 * @summary Convenience module-level `publish(requestId, revisionDigest, options)` verb.
 * @param {String} requestId
 * @param {String} revisionDigest
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function publish(requestId, revisionDigest, options = {}) {
    return createPublishExecutor(options).publish(requestId, revisionDigest, options);
}

/**
 * @summary Convenience module-level `readMetrics(providerId, options)` verb.
 * @param {String} providerId
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function readMetrics(providerId, options = {}) {
    return createPublishExecutor(options).readMetrics(providerId, options);
}

/**
 * @summary Convenience module-level `reply(options)` verb (disabled; refuses with primary source).
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function reply(options = {}) {
    return createPublishExecutor(options).reply(options);
}
