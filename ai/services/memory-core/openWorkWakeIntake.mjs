import {createHash}          from 'node:crypto';
import {withFileMutex}       from '../shared/fileMutex.mjs';
import RequestContextService from '../../mcp/server/shared/services/RequestContextService.mjs';
import GraphService          from './GraphService.mjs';
import MailboxService, {
    acceptedMessageProperties, isHumanOperatorIdentity, readBackgroundDeliveryState, resolvePrincipalClass
} from './MailboxService.mjs';
import WakeSubscriptionService                                              from './WakeSubscriptionService.mjs';
import {SYSTEM_SENDER}                                                      from '../../graph/mailboxRoots.mjs';
import {normalizeAgentIdentityNodeId}                                       from '../../graph/normalizeAgentIdentityNodeId.mjs';
import {
    composeOpenWorkWake, deploymentTaskId, OPEN_WORK_SETTLED_BY_MERGE_KINDS, validateOpenWorkObservation
} from '../fleet/openWorkWakeMessage.mjs';
import {ownOpenWorkOf, writeOpenWorkCopy}                                   from './openWorkCopyStore.mjs';
import {writeHostAxes}                                                      from './hostAxesStore.mjs';
import {parseOpenWorkWakeIdentity}                                          from './wakeCoalescePolicy.mjs';
import logger                                                               from '../../mcp/server/memory-core/logger.mjs';

/**
 * @module ai/services/memory-core/openWorkWakeIntake
 * @summary The plane's intake for the Fleet's open-work wakes. The Fleet producer runs host-side, in the operator's
 * verified session, and submits one bounded observation per wake. The plane composes the message and sends it as
 * `@system`, so the wake reads as a system observation: not the operator's own message, not operator steering, and
 * not first in its recipient's drain. `add_message` cannot reach this sender, and this intake accepts no text.
 * The same session reads back whether each admitted wake arrived, which is what certifies a silent holder.
 *
 * The same session publishes the projection's copy after each pulse ({@link publishOpenWorkCopy}), and each seat
 * reads its own entry ({@link readOwnOpenWork}); the store is `openWorkCopyStore.mjs`.
 *
 * One wake is one task, so a repeated admission answers the first receipt instead of writing again. The Fleet retries
 * a submission whose answer it lost. Deployment reminders also check their durable receipt on a cache miss.
 * Other kinds retain their process-local guarantee.
 */

const
    // The most wake messages one delivery read answers
    MAX_MESSAGE_IDS = 100,
    // The admissions a repeat can answer, newest last: days of wakes at the Fleet's pace
    MAX_ADMISSIONS  = 2000,
    admissions      = new Map();

/**
 * @summary Clear the process-local admission cache.
 */
export function resetOpenWorkWakeAdmissions() {
    admissions.clear()
}

/**
 * @summary The verified caller, admitted only when it is the Fleet's human operator: the gate every host-to-plane
 * open-work write passes, the wakes and the copy alike.
 * @param {String} surface The calling function, for an unavailable graph.
 * @param {String} action What the caller asked to do, for an unbound identity.
 * @param {String} [admitted='open-work wakes are'] What the refusal names as admitted.
 * @returns {{db: Object, operator: String}} The graph and the operator's identity node id.
 * @private
 */
function operatorOf(surface, action, admitted = 'open-work wakes are') {
    const
        db     = GraphService.requireDb(surface),
        caller = RequestContextService.getAgentIdentityNodeId();

    if (!caller) {
        throw RequestContextService.unboundIdentityError(action)
    }

    const operator = normalizeAgentIdentityNodeId(caller);

    if (!isHumanOperatorIdentity(db, operator)) {
        throw new Error(`Refused: ${admitted} admitted from the Fleet's human operator only, not from ${operator}.`)
    }

    return {db, operator}
}

/**
 * @summary The same planned id identifies both receipt replays and recipient-read lookups.
 * @param {String} taskId
 * @returns {String}
 */
function deploymentMessageId(taskId) {
    return 'MESSAGE:' + createHash('sha256').update(taskId).digest('hex')
}

/**
 * @summary A lost answer can outlive both processes. Bind the planned id to the original, verified envelope.
 * @param {Object} message The plane-composed deployment reminder.
 * @returns {Promise<Object>} The admission receipt, without redelivery on replay.
 */
async function admitDeploymentUpdate(message) {
    const {to, task} = message,
          messageId  = deploymentMessageId(task.id),
          previous   = await acceptedMessageProperties(messageId);

    if (!previous) return MailboxService.addMessage(message, {deferProjection: true, messageId});
    if (previous.from !== SYSTEM_SENDER.id || previous.to !== to || previous.task?.id !== task.id ||
        previous.task.observedBy !== task.observedBy || !previous.sentAt) {
        throw new Error('Refused deployment wake with conflicting receipt')
    }
    return {messageId, sentAt: previous.sentAt, priority: 'normal', status: 'sent'}
}

/**
 * @summary Cancels the plane's unanswered notices to people that a merge has settled
 * ({@link OPEN_WORK_SETTLED_BY_MERGE_KINDS}). Such a notice counts as an open question until somebody moves its Task.
 * Never throws: the merge's own wake is already stored, and what stays open here still ends at its deadline.
 * @param {Object} db
 * @param {Object} observation The admitted `post-merge` observation.
 * @returns {Promise<void>}
 * @private
 */
async function cancelMergedNotices(db, {number, repo}) {
    const failed = error => logger.error('[open-work] A notice about a merged pull request stays open:', error);

    try {
        const notices = db.storage.db.prepare(`
            SELECT m.id, json_extract(m.data, '$.properties') AS properties
            FROM Nodes h
                JOIN Edges e ON e.target = h.id AND e.type = 'SENT_TO'
                JOIN Nodes m ON m.id = e.source
            WHERE json_extract(h.data, '$.label') = 'AgentIdentity'
                AND json_extract(h.data, '$.properties.accountType') = 'human'
                AND json_extract(m.data, '$.properties.task.state') = 'Submitted'
        `).all();

        for (const {id, properties} of notices) {
            const about = parseOpenWorkWakeIdentity({properties: JSON.parse(properties)});

            if (about?.repo === repo && about.number === number && OPEN_WORK_SETTLED_BY_MERGE_KINDS.has(about.kind)) {
                await MailboxService.transitionTask({expectedCurrentState: 'Submitted', newState: 'Canceled', taskId: id}).catch(failed)
            }
        }
    } catch (error) {
        failed(error)
    }
}

/**
 * @summary Admits one open-work observation from the Fleet's human operator, composes its wake and sends it as
 * `@system`. The caller, the observation and the recipient are all checked before anything is written. The caller
 * is recorded as `task.observedBy`, read from the verified request identity, never from the arguments. A repeat of
 * the same wake answers the first receipt. A merge also ends the open notices to people about it.
 * @param {Object} args `{repo, number, head, kind, episode, to, failedChecks, ciRepair, unblocks, holder}`, per `validateOpenWorkObservation`.
 * @returns {Promise<Object>} The `addMessage` receipt; its `messageId` is what {@link readOpenWorkWakeDelivery} answers for.
 */
export async function admitOpenWorkWake(args) {
    const
        {db, operator: observedBy} = operatorOf('admitOpenWorkWake', 'admit an open-work wake'),
        {observation, errors}      = validateOpenWorkObservation(args);

    if (errors.length) {
        throw new Error(`Refused open-work observation: ${errors.join('; ')}.`)
    }

    const deployment = observation.kind === 'deployment-update';
    if (deployment && resolvePrincipalClass(db, observation.to) !== 'agent') {
        throw new Error('Refused deployment wake without a registered agent')
    }
    if (observation.kind !== 'host-disk-pressure-summary' &&
        (!['agent', 'human'].includes(resolvePrincipalClass(db, observation.to)) || !MailboxService.isReachableTarget(observation.to))) {
        throw new Error(`Refused open-work observation: ${observation.to} is not a registered agent or human identity.`)
    }

    const
        {task, ...message} = composeOpenWorkWake(observation),
        admissionKey       = task?.id ?? (observation.kind === 'host-disk-pressure-summary'
            ? JSON.stringify(['host-disk-pressure-summary', observation.hostDiskSummary.state, observation.episode])
            : JSON.stringify(['external-issue-reply', observation.to, observation.repo, observation.number, observation.episode]));

    // A repeat answers the first receipt, even while that write is in flight; a failed write keeps nothing
    if (admissions.has(admissionKey)) return admissions.get(admissionKey);

    const payload   = task ? {...message, task: {...task, observedBy}} : message;
    const admission = RequestContextService.run(
        {agentIdentityNodeId: SYSTEM_SENDER.id, principalClass: 'system', sessionId: 'open-work-wakes'},
        () => deployment
            ? withFileMutex(db.storage.db.name + '.deployment-update', () => admitDeploymentUpdate(payload)).then(({result}) => result)
            : MailboxService.addMessage(payload, {deferProjection: true}).then(async receipt => {
                observation.kind === 'post-merge' && await cancelMergedNotices(db, observation);
                return receipt
            })
    );

    admissions.set(admissionKey, admission);
    admission.catch(() => admissions.get(admissionKey) === admission && admissions.delete(admissionKey));
    admissions.size > MAX_ADMISSIONS && admissions.delete(admissions.keys().next().value);

    return admission
}

/**
 * @summary Answers, to the Fleet's human operator, whether each admitted wake arrived: one verdict per message from
 * the wake receiver's own dispatch records (`WakeSubscriptionService#readMessageDelivery`). A recipient can read
 * a deployment reminder before dispatch, suppressing the wake. Keep that evidence separate from the receiver verdict.
 * @param {Object}  args
 * @param {String[]} args.messageIds 1 to 100 wake message ids, as {@link admitOpenWorkWake}'s receipt names them.
 * @param {Boolean} [args.includeStages=false] When `true`, also returns `messageStages` joining in-memory coalescing queue snapshots with receiver spool records.
 * @returns {Promise<{deliveryReadable: Boolean, deliveryReadReason: String, messages: Object, messageStages?: Object}>}
 */
export async function readOpenWorkWakeDelivery({messageIds, includeStages = false} = {}) {
    const {db, operator} = operatorOf('readOpenWorkWakeDelivery', 'read open-work wake delivery');

    if (!Array.isArray(messageIds) || messageIds.length < 1 || messageIds.length > MAX_MESSAGE_IDS ||
        messageIds.some(id => typeof id !== 'string' || !/^MESSAGE:[\w-]{1,100}$/.test(id))) {
        throw new Error(`Refused: messageIds must be 1 to ${MAX_MESSAGE_IDS} wake message ids.`)
    }

    const report = await WakeSubscriptionService.readMessageDelivery(messageIds, includeStages ? {includeStages: true} : undefined);
    for (const id of messageIds) {
        if (!/^MESSAGE:[0-9a-f]{64}$/.test(id) || !report.messages?.[id]) continue;
        const row = db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id);
        if (!row) continue;
        const {from, to, task} = JSON.parse(row.data).properties ?? {};
        if (from !== SYSTEM_SENDER.id || task?.kind !== 'deployment-update' || task.observedBy !== operator ||
            typeof task.id !== 'string' || task.id !== deploymentTaskId({to, episode: task.episode, reminder: task.reminder}) ||
            deploymentMessageId(task.id) !== id) continue;
        const {readAt} = readBackgroundDeliveryState(id, to);
        if (readAt) report.messages[id] = {...report.messages[id], readAt}
    }
    return report
}

/**
 * @summary Publishes the Fleet's open-work copy from the Fleet's human operator. The verified caller is the
 * publisher, so the publication replaces only that publisher's entries. A tracked identity the graph does not hold
 * as an agent is refused and named; a malformed publication writes nothing.
 * @param {Object} args `{observedAt, coverage, reason, tracked, seats}`, per `openWorkCopyStore#writeOpenWorkCopy`.
 * @returns {Promise<{publishedAt: String, tracked: Number, refused: Array<{seat: String, reason: String}>}>}
 */
export async function publishOpenWorkCopy(args) {
    const {db, operator} = operatorOf('publishOpenWorkCopy', 'publish the open-work copy', 'the open-work copy is');

    return writeOpenWorkCopy(operator, args, {isAgent: seat => resolvePrincipalClass(db, seat) === 'agent'})
}

/**
 * @summary Publishes the Fleet's `COMPOSED_HOST_AXES` operational snapshot (`seats`) from the Fleet's
 * human operator. Uses the exact same verified human-operator gate as {@link publishOpenWorkCopy};
 * managed-seat callers, unbound callers, and Bridge tokens are refused, and this channel carries zero
 * class-9 governance authority. A malformed publication writes nothing so the prior copy ages cleanly.
 * @param {Object} args `{publishedAt, seats}`, per `hostAxesStore#writeHostAxes`.
 * @returns {Promise<{receivedAt: String, publishedAt: String, seatCount: Number, identityCount: Number}>}
 */
export async function publishHostAxes(args) {
    const {operator} = operatorOf('publishHostAxes', 'publish host axes', 'host-axes operational publications are');

    return writeHostAxes(operator, args)
}

/**
 * @summary The caller's own open work from the plane's copy, with its freshness. It binds to the verified identity
 * and takes no seat, so no caller reads another seat's work.
 * @returns {Promise<Object>} `openWorkCopyStore#ownOpenWorkOf`'s answer for the caller.
 */
export async function readOwnOpenWork() {
    const caller = RequestContextService.getAgentIdentityNodeId();

    if (!caller) {
        throw RequestContextService.unboundIdentityError('read own open work')
    }

    return ownOpenWorkOf(normalizeAgentIdentityNodeId(caller))
}
