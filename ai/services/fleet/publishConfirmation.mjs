/**
 * @module ai/services/fleet/publishConfirmation
 * @summary Unredacted confirmation prompts and pre-prompt refusal guards for `approvePublishRevision`
 * and upward `setPublishSwitch` moves.
 */

import {isNonEmptyString, isPlainObject, normalizeMailboxIdentityForComparison}                                                         from '../memory-core/helpers/mailboxReadStateClassifier.mjs';
import {assertPublish, assertPublishDigestMatches, assertPublishRequestActionable, isRequestPublishState, requireActivePublishRevision} from '../memory-core/helpers/publishDigest.mjs';
import {buildConfirmationRequiredResponse, revealInvisibleCharacters}                                                                   from './acp/permissionFormatting.mjs';
import {PUBLISH_CHANNELS, REFUSAL_CODES, SWITCH_STATE_RANK, SWITCH_STATES, canonicalizePeerId, isValidSwitchState}                      from './fleetCustodyStore.mjs';

const
    channelLabels      = Object.freeze({x: 'X', linkedin: 'LinkedIn'}),
    mediaLabels        = [['picture', 'pictures'], ['film', 'films'], ['other attachment', 'other attachments']],
    switchConsequences = Object.freeze({
        [SWITCH_STATES.approveBatch]       : 'Each post still needs an approval before it goes out.',
        [SWITCH_STATES.autoApproveAttested]: 'Posts with a cross-family review then go out without a question.',
        [SWITCH_STATES.autoApprove]        : 'Posts then go out without a question.'
    }),
    fail               = (code, reason, extra) => ({ok: false, refused: code, code, ...extra, reason}),
    formatChannelLabel = channel => Object.hasOwn(channelLabels, channel) ? channelLabels[channel] : channel;

/** @summary Formats non-zero stored media counts as `Media: …`, or `null` when none exist. @private */
function formatMediaLine(media) {
    if (!Array.isArray(media) || !media.length) return null;
    const counts = [0, 0, 0];
    for (const item of media) {
        const mime = typeof item?.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : '';
        counts[mime.startsWith('image/') ? 0 : (mime.startsWith('video/') ? 1 : 2)]++;
    }
    return `Media: ${counts.map((n, i) => n && `${n} ${mediaLabels[i][n === 1 ? 0 : 1]}`).filter(Boolean).join(', ')}`;
}

/** @summary Builds a frozen unredacted `asked` prompt with trusted header lines first and prose text to its end. @private */
function buildPublishAsked({kind, summary, headerLines = [], text = null, textLabel = null}) {
    const cleanSummary = revealInvisibleCharacters(summary),
          cleanHeaders = headerLines.map(line => revealInvisibleCharacters(line)),
          cleanText    = text === null ? null : revealInvisibleCharacters(text, {prose: true}),
          hidden       = [...new Set([...cleanSummary.hiddenCodePoints, ...cleanHeaders.flatMap(e => e.hiddenCodePoints), ...(cleanText?.hiddenCodePoints ?? [])])].sort(),
          header       = cleanHeaders.map(entry => entry.text).join('\n'),
          body         = cleanText === null ? null : (textLabel ? `${textLabel}\n${cleanText.text}` : cleanText.text),
          details      = header && body !== null ? `${header}\n\n${body}` : (header || body || null);
    return Object.freeze({
        agentTitle      : null, command: null, details, hasHiddenCharacters: hidden.length > 0,
        hiddenCodePoints: Object.freeze(hidden), kind, paths: Object.freeze([]), summary: cleanSummary.text
    });
}

/** @summary Pre-validates an unconfirmed `approvePublishRevision` call and returns `confirmation-required`. */
export async function askPublishApprovalConfirmation({writer, params = {}, resolveViewer = null} = {}) {
    if (typeof writer?.approvePublishRevision !== 'function') return {status: 'not-wired', reason: 'fleet: operator publish approval writer not wired'};
    if (!isPlainObject(params)) return {status: 'rejected', reason: 'approvePublishRevision: params must be a plain object'};
    const targetId = params.taskId ?? params.messageId;
    if (!isNonEmptyString(targetId))              return {status: 'rejected',  reason: 'approvePublishRevision: taskId / messageId must be a non-empty string'};
    if (!isNonEmptyString(params.revisionDigest)) return {status: 'rejected',  reason: 'approvePublishRevision: revisionDigest must be a non-empty string'};
    if (params.revisionNumber !== undefined && !(Number.isInteger(params.revisionNumber) && params.revisionNumber >= 1)) return {status: 'rejected', reason: 'approvePublishRevision: revisionNumber must be a positive integer'};
    if (typeof writer.getMessage !== 'function')  return {status: 'not-wired', reason: 'fleet: operator publish approval reader not wired'};

    const id = targetId.trim();
    try {
        const message = await writer.getMessage({messageId: id, keepUnread: true});
        assertPublish(isPlainObject(message), REFUSAL_CODES.notFound, `Task not found: ${id}`);
        assertPublish(isRequestPublishState(message) || isPlainObject(message.revision?.payload), 'refused: not-requestPublish', `Message ${id} is not a requestPublish Task.`);
        const viewer = typeof resolveViewer === 'function' ? resolveViewer() : null;
        assertPublish(!(viewer?.ok && isNonEmptyString(message.to) && normalizeMailboxIdentityForComparison(viewer.agentIdentityNodeId) !== normalizeMailboxIdentityForComparison(message.to)),
            'refused: unauthorized', `Only the assigned human operator may approve a requestPublish revision (caller='${viewer?.agentIdentityNodeId}').`);
        assertPublishRequestActionable(message, id, 'approve');
        const revision = requireActivePublishRevision(message, id, 'approve');
        assertPublishDigestMatches(params.revisionDigest.trim(), revision.revisionDigest, revision.revisionNumber, {actualRevisionNumber: params.revisionNumber, label: 'Approval digest'});
        const payload = revision.payload;
        assertPublish(isPlainObject(payload) && isNonEmptyString(payload.account) && isNonEmptyString(payload.channel) && isNonEmptyString(payload.text),
            'refused: revision', `Task ${id} stored revision is missing account, channel, or text.`);
        const channelLabel = formatChannelLabel(payload.channel.trim()),
              headerLines  = [
                  `Account: ${payload.account.trim()} on ${channelLabel}`,
                  formatMediaLine(payload.media),
                  isNonEmptyString(payload.inReplyTo)    ? `In reply to: ${payload.inReplyTo.trim()}`       : null,
                  isNonEmptyString(payload.scheduledFor) ? `Scheduled for: ${payload.scheduledFor.trim()}` : null
              ].filter(Boolean);
        return buildConfirmationRequiredResponse({
            asked: buildPublishAsked({kind: 'publish_approval', summary: `Approve publish to ${payload.account.trim()} on ${channelLabel}`, headerLines, text: payload.text}),
            extra: {messageId: id, revisionDigest: revision.revisionDigest, revisionNumber: revision.revisionNumber, taskId: id}
        });
    } catch (error) {
        return fail(error?.code || 'refused', error?.message || 'approval refused');
    }
}

/** @summary Pre-validates an unconfirmed `setPublishSwitch` call; asks on upward moves, applies downward/equal. */
export async function askPublishSwitchConfirmation({store, peer, channel, to, expectedFrom, reason, apply}) {
    const canonicalPeer = canonicalizePeerId(peer);
    if (!canonicalPeer || !Object.values(PUBLISH_CHANNELS).includes(channel) || !isValidSwitchState(to) || !isValidSwitchState(expectedFrom)) return apply();
    const currentState = await store.getSwitchState({peer: canonicalPeer, channel});
    if (!isValidSwitchState(currentState)) return fail(REFUSAL_CODES.switch, `${REFUSAL_CODES.switch} — unknown publish switch state '${String(currentState)}'`);
    if (expectedFrom !== currentState) return fail(REFUSAL_CODES.switchMoved, `${REFUSAL_CODES.switchMoved} — switch for ${canonicalPeer} × ${channel} is currently '${currentState}', expected '${expectedFrom}'`, {currentState});
    if (SWITCH_STATE_RANK[to] <= SWITCH_STATE_RANK[currentState]) return apply();
    if (!isNonEmptyString(reason)) return fail(REFUSAL_CODES.reason, `${REFUSAL_CODES.reason} — a reason is required to promote a publish switch`);
    const channelLabel = formatChannelLabel(channel),
          consequence  = Object.hasOwn(switchConsequences, to) ? ` ${switchConsequences[to]}` : '',
          headerLines  = [`Automatic posting for ${canonicalPeer} on ${channelLabel}: from "${currentState}" to "${to}".${consequence}`];
    return buildConfirmationRequiredResponse({
        asked: buildPublishAsked({kind: 'publish_switch', summary: `${canonicalPeer} on ${channelLabel}: ${currentState} -> ${to}`, headerLines, text: reason.trim(), textLabel: "The agent's reason:"}),
        extra: {channel, currentState, peer: canonicalPeer, to}
    });
}
