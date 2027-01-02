/**
 * @module ai/services/fleet/publishConfirmation
 * @summary Human-confirmation gate and canonical `asked` prompt formatters for outbound publish
 * approvals (`approvePublishRevision`) and upward publish-switch moves (`setPublishSwitch`).
 *
 * Every confirmation envelope is assembled through {@link buildConfirmationRequiredResponse} and
 * {@link formatPermissionPrompt} in `ai/services/fleet/acp/permissionFormatting.mjs` so publish
 * prompts share the exact wire envelope, redaction, and invisible-character revelation guarantees
 * used by ACP permissions, seat options, and LM Studio model-lane switches.
 */

import {
    computePublishRevisionDigest,
    digestMatches,
    isRequestPublishState
} from '../memory-core/helpers/publishDigest.mjs';
import {
    buildConfirmationRequiredResponse,
    formatPermissionPrompt
} from './acp/permissionFormatting.mjs';
import {redactValue} from './acp/transcriptParts.mjs';
import {
    PUBLISH_CHANNELS,
    REFUSAL_CODES,
    SWITCH_STATES,
    SWITCH_STATE_RANK
} from './fleetCustodyStore.mjs';

/**
 * @summary Reports whether `value` is a non-null, non-array object.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/**
 * @summary Reports whether `value` is a non-blank string.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0
}

/**
 * @summary Canonicalizes a peer or operator identity string to its `@<login>` form.
 * @param {*} value
 * @returns {String|null}
 * @private
 */
function canonicalizePeerId(value) {
    if (typeof value !== 'string') return null;

    const trimmed = value.trim().replace(/^@+/, '');

    return trimmed ? `@${trimmed}` : null
}

/**
 * @summary Case-insensitive canonical `@<login>` equality check.
 * @param {*} left
 * @param {*} right
 * @returns {Boolean}
 * @private
 */
function sameCanonicalIdentity(left, right) {
    const
        a = canonicalizePeerId(left),
        b = canonicalizePeerId(right);

    return Boolean(a && b && a.toLowerCase() === b.toLowerCase())
}

/**
 * @summary Resolves the active revision record and payload from a stored `requestPublish` message.
 * @param {Object} message Stored message returned by `composeWriter.getMessage`.
 * @returns {{currentRevision: Object|null, payload: Object|null}}
 * @private
 */
function resolveStoredRevision(message) {
    const
        revisions       = Array.isArray(message?.revisions)
            ? message.revisions
            : (Array.isArray(message?.task?.revisions) ? message.task.revisions : []),
        latestFromList  = revisions.length > 0 ? revisions[revisions.length - 1] : null,
        currentRevision = message?.revision ?? latestFromList ?? message?.task?.revision ?? null,
        payload         = currentRevision?.payload ?? latestFromList?.payload ?? message?.requestPublish ?? message?.task?.requestPublish ?? null;

    return {currentRevision, payload}
}

/**
 * @summary Reads the currently stored switch state for `(canonicalPeer, channel)` from `store`,
 * falling back fail-closed to the strictest state (`'approve each'`) when absent.
 * @param {Object} store Publish switch store collaborator.
 * @param {String} canonicalPeer Canonical `@<login>` peer identifier.
 * @param {String} channel Validated publish channel (`'x' | 'linkedin'`).
 * @returns {Promise<String>}
 * @private
 */
async function readStoredSwitchState(store, canonicalPeer, channel) {
    let state = null;

    if (typeof store.getSwitchState === 'function') {
        state = await store.getSwitchState({peer: canonicalPeer, channel})
    } else if (typeof store.readPeerSwitches === 'function') {
        const snap = await store.readPeerSwitches({peer: canonicalPeer});

        state = snap?.channels?.[channel]?.state ?? null
    } else if (typeof store.read === 'function') {
        state = await store.read({peer: canonicalPeer, channel})
    }

    return Object.hasOwn(SWITCH_STATE_RANK, state) ? state : SWITCH_STATES.approveEach
}

/**
 * @summary Counts stored media attachments by picture (`image/*`), film (`video/*`), and any other
 * MIME types, returning both structured counts and a human-readable summary string.
 * @param {Object[]} [media=[]] Stored media descriptors (`{uri, sha256, mimeType}`).
 * @returns {{films: Number, other: Number, pictures: Number, summary: String, total: Number}}
 */
export function summarizePublishMedia(media = []) {
    const list     = Array.isArray(media) ? media : [];
    let   pictures = 0,
        films    = 0,
        other    = 0;

    for (const item of list) {
        const mime = typeof item?.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : '';

        if (mime.startsWith('image/')) {
            pictures++
        } else if (mime.startsWith('video/')) {
            films++
        } else {
            other++
        }
    }

    const
        plural = (count, singular, pluralWord) => `${count} ${count === 1 ? singular : pluralWord}`,
        parts  = [plural(pictures, 'picture', 'pictures'), plural(films, 'film', 'films')];

    if (other > 0) {
        parts.push(plural(other, 'other attachment', 'other attachments'))
    }

    return {
        films,
        other,
        pictures,
        summary: parts.join(', '),
        total  : list.length
    }
}

/**
 * @summary Composes the canonical frozen `asked` prompt for an unconfirmed `approvePublishRevision`
 * call strictly from stored revision fields: account and channel in `summary`, full stored post
 * text and picture/film counts in `details`, with secrets redacted and invisible characters revealed.
 * @param {Object}   params
 * @param {String}   params.account Stored target account identifier.
 * @param {String}   params.channel Stored target publish channel (`'x' | 'linkedin'`).
 * @param {Object[]} [params.media=[]] Stored media attachment descriptors.
 * @param {String}   params.text Full stored post body text.
 * @returns {Readonly<Object>}
 */
export function formatPublishApprovalConfirmationPrompt({account, channel, media = [], text} = {}) {
    const
        mediaSummary = summarizePublishMedia(media),
        command      = `Approve publish to ${account} on ${channel}`;

    return formatPermissionPrompt(redactValue({
        kind    : 'publish_approval',
        rawInput: {
            command,
            media: mediaSummary.summary,
            text
        }
    }))
}

/**
 * @summary Composes the canonical frozen `asked` prompt for an unconfirmed upward `setPublishSwitch`
 * move: whose posts (`peer`), on which channel, from the currently stored state to the target state
 * (plus optional reason), with secrets redacted and invisible characters revealed.
 * @param {Object} params
 * @param {String} params.channel Target publish channel (`'x' | 'linkedin'`).
 * @param {String} params.currentState Currently stored switch state.
 * @param {String} params.peer Canonical `@<login>` peer identifier.
 * @param {String} [params.reason=''] Optional promotion reason.
 * @param {String} params.to Proposed target switch state.
 * @returns {Readonly<Object>}
 */
export function formatPublishSwitchConfirmationPrompt({channel, currentState, peer, reason = '', to} = {}) {
    const
        trimmedReason = typeof reason === 'string' ? reason.trim() : '',
        suffix        = trimmedReason ? ` — ${trimmedReason}` : '',
        command       = `${peer} on ${channel}: ${currentState} -> ${to}${suffix}`;

    return formatPermissionPrompt(redactValue({
        kind    : 'publish_switch',
        rawInput: {command}
    }))
}

/**
 * @summary Executes the confirmation-gated `approvePublishRevision` bridge flow.
 * Validates target id, `revisionDigest`, and optional boolean `confirmed` first. When `confirmed !== true`,
 * loads the stored `requestPublish` revision via `writer.getMessage({messageId, keepUnread: true})`,
 * refuses missing requests, non-`requestPublish` messages, unauthorized callers, or digest/revision
 * mismatches BEFORE prompting, and otherwise returns the shared `confirmation-required` envelope
 * populated strictly from stored revision fields without mutating storage. When `confirmed === true`,
 * forwards only whitelisted approval fields to `writer.approvePublishRevision`.
 * @param {Object}        options
 * @param {Object|null}   options.writer Operator compose writer exposing `approvePublishRevision` and `getMessage`.
 * @param {Object}        [options.params={}] Wire parameters (`{taskId?, messageId?, revisionDigest, revisionNumber?, confirmed?}`).
 * @param {Function|null} [options.resolveViewer=null] Returns `{ok, agentIdentityNodeId}` for the admitted viewer.
 * @param {Function|null} [options.onApproved=null] Invoked after a confirmed approval write succeeds.
 * @returns {Promise<Object>}
 */
export async function approvePublishRevisionWithConfirmation({
    writer,
    params        = {},
    resolveViewer = null,
    onApproved    = null
} = {}) {
    if (typeof writer?.approvePublishRevision !== 'function') {
        return {status: 'not-wired', reason: 'fleet: operator publish approval writer not wired'}
    }

    if (!isPlainObject(params)) {
        return {status: 'rejected', reason: 'approvePublishRevision: params must be a plain object'}
    }

    const targetId = params.taskId ?? params.messageId;

    if (!isNonEmptyString(targetId)) {
        return {status: 'rejected', reason: 'approvePublishRevision: taskId / messageId must be a non-empty string'}
    }

    const {confirmed, revisionDigest, revisionNumber} = params;

    if (!isNonEmptyString(revisionDigest)) {
        return {status: 'rejected', reason: 'approvePublishRevision: revisionDigest must be a non-empty string'}
    }

    if (confirmed !== undefined && typeof confirmed !== 'boolean') {
        return {status: 'rejected', reason: 'approvePublishRevision: confirmed must be a boolean'}
    }

    const
        id            = targetId.trim(),
        trimmedDigest = revisionDigest.trim();

    if (confirmed !== true) {
        if (typeof writer.getMessage !== 'function') {
            return {status: 'not-wired', reason: 'fleet: operator publish approval reader not wired'}
        }

        let message;

        try {
            message = await writer.getMessage({messageId: id, keepUnread: true})
        } catch (error) {
            const code = error?.code || 'refused';

            return {ok: false, refused: code, code, reason: error?.message || 'approval refused'}
        }

        if (!isPlainObject(message)) {
            return {
                ok     : false,
                refused: REFUSAL_CODES.notFound,
                code   : REFUSAL_CODES.notFound,
                reason : `Task not found: ${id}`
            }
        }

        if (!isRequestPublishState(message) && !isPlainObject(message.revision?.payload)) {
            return {
                ok     : false,
                refused: 'refused: not-requestPublish',
                code   : 'refused: not-requestPublish',
                reason : `requestPublish refused: not-requestPublish — Message ${id} is not a requestPublish Task.`
            }
        }

        const viewer = typeof resolveViewer === 'function' ? resolveViewer() : null;

        if (viewer?.ok && isNonEmptyString(message.to) && !sameCanonicalIdentity(viewer.agentIdentityNodeId, message.to)) {
            return {
                ok     : false,
                refused: 'refused: unauthorized',
                code   : 'refused: unauthorized',
                reason : `Only the assigned human operator may approve a requestPublish revision (caller='${viewer.agentIdentityNodeId}').`
            }
        }

        const {currentRevision, payload} = resolveStoredRevision(message);

        if (!isNonEmptyString(currentRevision?.revisionDigest)) {
            return {
                ok     : false,
                refused: 'refused: revision',
                code   : 'refused: revision',
                reason : `requestPublish refused: revision — Task ${id} has no active revision to approve.`
            }
        }

        if (!digestMatches(trimmedDigest, currentRevision.revisionDigest) ||
            (revisionNumber !== undefined && revisionNumber !== currentRevision.revisionNumber)) {
            return {
                ok     : false,
                refused: 'refused: digest-mismatch',
                code   : 'refused: digest-mismatch',
                reason : `requestPublish refused: digest-mismatch — Approval digest '${trimmedDigest}' does not match current revision ${currentRevision.revisionNumber} digest '${currentRevision.revisionDigest}'.`
            }
        }

        if (!isPlainObject(payload) || !isNonEmptyString(payload.account) || !isNonEmptyString(payload.channel) || !isNonEmptyString(payload.text)) {
            return {
                ok     : false,
                refused: 'refused: revision',
                code   : 'refused: revision',
                reason : `requestPublish refused: revision — Task ${id} stored revision is missing account, channel, or text.`
            }
        }

        if (isNonEmptyString(payload.format)) {
            const recomputedDigest = computePublishRevisionDigest({
                account  : payload.account.trim(),
                channel  : payload.channel,
                format   : payload.format,
                inReplyTo: payload.inReplyTo ?? null,
                media    : Array.isArray(payload.media) ? payload.media : [],
                text     : payload.text
            });

            if (!digestMatches(recomputedDigest, currentRevision.revisionDigest)) {
                return {
                    ok     : false,
                    refused: 'refused: digest-mismatch',
                    code   : 'refused: digest-mismatch',
                    reason : `requestPublish refused: digest-mismatch — Stored revision payload does not match revision ${currentRevision.revisionNumber} digest '${currentRevision.revisionDigest}'.`
                }
            }
        }

        const asked = formatPublishApprovalConfirmationPrompt({
            account: payload.account.trim(),
            channel: payload.channel,
            media  : Array.isArray(payload.media) ? payload.media : [],
            text   : payload.text
        });

        return buildConfirmationRequiredResponse({
            asked,
            extra: {
                messageId     : id,
                revisionDigest: currentRevision.revisionDigest,
                revisionNumber: currentRevision.revisionNumber,
                taskId        : id
            }
        })
    }

    try {
        const result = await writer.approvePublishRevision({
            taskId        : id,
            messageId     : id,
            revisionDigest: trimmedDigest,
            ...(revisionNumber !== undefined ? {revisionNumber} : {})
        });

        onApproved?.();
        return result
    } catch (error) {
        const code = error?.code || 'refused';

        return {ok: false, refused: code, code, reason: error?.message || 'approval refused'}
    }
}

/**
 * @summary Executes the confirmation-gated `setPublishSwitch` bridge flow.
 * Returns synchronously when the switch store is unwired, the viewer identity fails closed, or
 * `confirmed` is not a boolean. Otherwise checks the currently stored switch state's rank in
 * `SWITCH_STATE_RANK` (never trusting caller-supplied `expectedFrom`): strictly upward (looser)
 * transitions without `confirmed: true` mutate nothing and return the shared `confirmation-required`
 * envelope naming peer, channel, stored state, and target state; downward or equal transitions
 * proceed immediately without asking; confirmed transitions forward directly to `store.setSwitch`.
 * @param {Object}        options
 * @param {Object|null}   options.store Publish switch store exposing `setSwitch` and `getSwitchState`/`readPeerSwitches`.
 * @param {Function|null} options.resolveViewer Returns `{ok, agentIdentityNodeId}` for the admitted viewer.
 * @param {Object}        [options.params={}] Wire parameters (`{peer, channel, to, expectedFrom, reason?, confirmed?}`).
 * @returns {Promise<Object>|Object}
 */
export function setPublishSwitchWithConfirmation({store, resolveViewer, params = {}} = {}) {
    if (typeof store?.setSwitch !== 'function') {
        return {status: 'not-wired', reason: 'fleet: publish switch store not wired'}
    }

    const viewer = typeof resolveViewer === 'function' ? resolveViewer() : null;

    if (!viewer?.ok) return viewer;

    const
        safeParams                                           = isPlainObject(params) ? params : {},
        {peer, channel, to, expectedFrom, reason, confirmed} = safeParams;

    if (confirmed !== undefined && typeof confirmed !== 'boolean') {
        return {status: 'rejected', reason: 'setPublishSwitch: confirmed must be a boolean'}
    }

    const
        canonicalPeer = canonicalizePeerId(peer),
        validChannel  = Object.values(PUBLISH_CHANNELS).includes(channel),
        validTarget   = Object.hasOwn(SWITCH_STATE_RANK, to);

    if (!canonicalPeer || !validChannel || !validTarget || confirmed === true) {
        return store.setSwitch({
            peer,
            channel,
            to,
            expectedFrom,
            reason,
            who: viewer.agentIdentityNodeId
        })
    }

    return (async () => {
        const storedState = await readStoredSwitchState(store, canonicalPeer, channel);

        if (SWITCH_STATE_RANK[to] > SWITCH_STATE_RANK[storedState]) {
            const asked = formatPublishSwitchConfirmationPrompt({
                channel,
                currentState: storedState,
                peer        : canonicalPeer,
                reason,
                to
            });

            return buildConfirmationRequiredResponse({
                asked,
                extra: {
                    channel,
                    currentState: storedState,
                    peer        : canonicalPeer,
                    to
                }
            })
        }

        // Prevent a concurrent downgrade between the stored-state read and `store.setSwitch` from
        // turning an unconfirmed call with an upward-looking `expectedFrom` into a promotion.
        if (Object.hasOwn(SWITCH_STATE_RANK, expectedFrom) && SWITCH_STATE_RANK[to] > SWITCH_STATE_RANK[expectedFrom]) {
            return {
                ok          : false,
                refused     : REFUSAL_CODES.switchMoved,
                code        : REFUSAL_CODES.switchMoved,
                currentState: storedState,
                reason      : `${REFUSAL_CODES.switchMoved} — switch for ${canonicalPeer} × ${channel} is currently '${storedState}', expected '${expectedFrom}'`
            }
        }

        return store.setSwitch({
            peer,
            channel,
            to,
            expectedFrom,
            reason,
            who: viewer.agentIdentityNodeId
        })
    })()
}
