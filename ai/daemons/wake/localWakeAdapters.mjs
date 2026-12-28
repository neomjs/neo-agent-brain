/**
 * @module ai/daemons/wake/localWakeAdapters
 * @summary Graphless local adapter boundary for the signed host wake receiver.
 *
 * Every route resolves from host-local metadata or a live local process/session envelope. There
 * is no GraphService, SQLite, graph query, Memory Core config, or database path in this dependency
 * closure. Unknown/missing/stale local authority fails closed and leaves the mailbox authoritative.
 * Container Memory Core remains the owner of graph-resident presence and wake-policy decisions.
 */
import crypto             from 'node:crypto';
import fs                 from 'fs-extra';
import os                 from 'node:os';
import path               from 'node:path';
import {spawn, spawnSync} from 'node:child_process';

import {applyHarnessMetadataDefaults}          from './hostHarnessMetadata.mjs';
import {COURIER_ADAPTER, deliverClaudeCourier} from './claudeCourierTransport.mjs';
import {
    INSTANCE_NOT_RUNNING,
    getDefaultInstanceTarget,
    resolveGuiInstancePid
} from './instanceResolver.mjs';
import {withOutboxLock}       from './outboxLock.mjs';
import {readProcessStartTime} from '../../services/shared/processStartTime.mjs';
import {readSeatLastRunModel} from '../../scripts/lifecycle/hooks/claude/seatModelGuardHook.mjs';
import {
    ROTATION_ABORTED,
    ROTATION_ACTIVATION_LOST,
    ROTATION_APP_CLOSED,
    ROTATION_APP_SETTLE_MS,
    ROTATION_ATTEMPT_TIMED_OUT,
    ROTATION_EXPIRED,
    ROTATION_SCREEN_LOCKED,
    ROTATION_SUPERSEDED,
    ROTATION_TIMEOUT_CONFIRMED_DELIVERED,
    SYSTEM_EVENTS_UNAVAILABLE,
    SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION,
    evaluateHumanInput,
    isPreActivationSystemEventsFailure,
    isPreSessionFailure,
    isRotationExpired,
    isSessionRotation,
    rotationDeadline,
    rotationPrompt
} from './sessionRotation.mjs';
import {
    reconcileSystemEventsRelaunchReceipt,
    recoverStuckSystemEvents
} from './systemEventsRecovery.mjs';
import {selectWakeDirective} from './wakeLaneDirective.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * @summary Returns true when a URL or envelope hostname resolves to a local loopback literal.
 * @param {String} hostname
 * @returns {Boolean}
 * @private
 */
function isLoopbackHost(hostname) {
    return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase().replace(/^\[|\]$/g, ''));
}
const ABORTABLE_ADAPTERS = new Set([
    'acp-session',
    'opencode-server',
    'kimi-server',
    'webhook',
    'test-hang-abortable'
]);
const OPENCODE_REBIND_SETTLE_MS = 50;
let   deliveryPromise           = Promise.resolve();

/**
 * @summary Formats the structured Shape-B digest into the resident wake prompt.
 * @param {Object} envelope Signed wake/digest envelope.
 * @returns {String}
 */
export function formatLocalWakeDigest(envelope = {}) {
    const payload       = envelope.payload || {};
    const breakdown     = payload.breakdown || {};
    const total         = Number(payload.totalEvents) || 0;
    const identity      = envelope.agentIdentity || 'unknown';
    const latestMessage = breakdown.sent_to_me?.latest || {};
    const priority      = normalizeWakePriority(
        breakdown.sent_to_me?.highestPriority || latestMessage.priority
    );
    const lines = [`[WAKE][priority:${priority}] ${total} events for ${identity}:`];

    if (breakdown.sent_to_me?.count > 0) {
        const latestPriority = normalizeWakePriority(latestMessage.priority);
        const prioritySuffix = latestPriority === priority ? '' : `, latest priority: ${latestPriority}`;
        const latest         = latestMessage.subject
            ? `"${latestMessage.subject}"${latestMessage.from ? ` from ${latestMessage.from}` : ''}${prioritySuffix}`
            : latestMessage.messageId || 'mailbox event';
        // COUNTS QUEUED EVENTS, and says so. Nothing on this path consults read-state - grep this
        // file and `wakeDigestBuilder.mjs` for readAt/unread and both return zero. A message
        // delivered, read and acted on hours ago still contributes its queued event here, so
        // "new messages" named a number this code cannot produce. Renaming is the honest half of
        // the repair; reconciling against the unread set is the other half and is not this change.
        lines.push(`- ${breakdown.sent_to_me.count} message events (latest: ${latest})`);
    }
    if (breakdown.task_state_changed?.count > 0) {
        const latest = breakdown.task_state_changed.latest || {};
        lines.push(`- ${breakdown.task_state_changed.count} task state changes` +
            `${latest.taskId ? ` (latest: ${latest.taskId} → ${latest.newState || 'changed'})` : ''}`);
    }
    if (breakdown.permission_granted?.count > 0) {
        lines.push(`- ${breakdown.permission_granted.count} permission grants`);
    }
    if (breakdown.heartbeat_pulse?.count > 0) {
        const latest  = breakdown.heartbeat_pulse.latest || {};
        const summary = decodeHeartbeatPulseSummary(latest.pulseId);
        let   extra   = '';

        if (summary?.source === 'github-notification') {
            extra = `; latest GitHub ${summary.latest?.reason || 'notification'}: ` +
                `"${summary.latest?.title || summary.latest?.id || 'untitled'}"` +
                `${formatPullRequestStateEcho(summary)}` +
                `${summary.latest?.url ? ` (${summary.latest.url})` : ''}`;
        } else if (summary?.source === 'idle-out-nudge') {
            // Same shape as `wakeDigestBuilder.mjs` — the two renderers move together.
            extra = `; idle-out nudge — ${summary.reason || 'idle'}; ` +
                `next: ${summary.nextAction || 'take the plan\'s next step'}` +
                (summary.laneState  ? `; your last ${summary.laneState}` : '') +
                (summary.sunsetRule ? `; ${summary.sunsetRule}`          : '');
        }

        lines.push(`- ${breakdown.heartbeat_pulse.count} heartbeat pulses${extra}`);
    }

    const directive = selectWakeDirective({
        content  : Boolean(breakdown.sent_to_me?.count || breakdown.task_state_changed?.count || breakdown.permission_granted?.count),
        heartbeat: breakdown.heartbeat_pulse?.count > 0,
        priority
    });

    if (directive) {
        lines.push('', directive);
    }

    return lines.join('\n');
}

/**
 * @summary Normalizes a digest priority to the A2A mailbox vocabulary.
 * @param {String} priority
 * @returns {'low'|'normal'|'high'}
 * @private
 */
function normalizeWakePriority(priority) {
    return ['low', 'normal', 'high'].includes(priority) ? priority : 'normal';
}

/**
 * @summary Decodes a bounded structured heartbeat summary embedded in a pulse id.
 * @param {String} pulseId
 * @returns {Object|null}
 * @private
 */
function decodeHeartbeatPulseSummary(pulseId = '') {
    const separator = pulseId.indexOf('.');
    if (separator <= 0) return null;

    const source = pulseId.slice(0, separator);
    if (!['github-notification', 'idle-out-nudge'].includes(source)) return null;

    try {
        const parsed = JSON.parse(Buffer.from(pulseId.slice(separator + 1), 'base64url').toString('utf8'));
        return parsed?.source === source ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * @summary Formats the optional live pull-request state echo in a heartbeat summary.
 * @param {Object} summary
 * @returns {String}
 * @private
 */
function formatPullRequestStateEcho(summary = {}) {
    const pullRequest = summary.latest?.pullRequest;
    if (!pullRequest?.state || !pullRequest?.number) return '';

    const mergedAt  = pullRequest.mergedAt  ? `, mergedAt ${pullRequest.mergedAt}`   : '';
    const checkedAt = pullRequest.checkedAt ? `, checkedAt ${pullRequest.checkedAt}` : '';
    return ` [PR #${pullRequest.number}: ${pullRequest.state}${mergedAt}${checkedAt}]`;
}

/**
 * @summary Dispatches one accepted receiver record through its selected local adapter.
 *
 * Calls are globally serialized to preserve GUI focus safety. The attempt-bound caller may return
 * `unknown` for a non-abortable adapter while the underlying serialized promise settles; later
 * dispatches still remain queued behind that real completion.
 *
 * @param {Object} record Durable receiver record (optional pre-built `record.digest` overrides `formatLocalWakeDigest(record.envelope)`).
 * @param {Object} [dependencies] Injectable host effects and optional serialized `beforeDispatch` gate.
 * @returns {Promise<'delivered'|'failed'|'unknown'|{outcome:'delivered'|'failed'|'skipped'|'deferred'|'unknown',outcomeReason:String,late?:Promise<*>}>}
 *   A bare outcome string, or `{outcome, outcomeReason}` when a cause was captured; a timed-out GUI
 *   rotation also attaches `late` so the receiver can wait for the in-flight attempt to settle before
 *   asking again. The receiver accepts either shape, so the reason channel is additive.
 *   A skip always names its cause ({@link skipped}).
 */
export async function dispatchLocalWake(record, dependencies = {}) {
    const meta          = record?.route?.harnessTargetMetadata || {};
    const adapterConfig = record?.route?.adapterConfig || {};
    const adapter       = meta.adapter || (meta.addressType === 'webhookUrl' ? 'webhook' : null);
    const timeoutMs     = adapterConfig.attemptTimeoutMs;
    const controller    = new AbortController();
    const rotation      = isSessionRotation(record?.envelope);
    // A rotation types its own first prompt; a caller-supplied digest preserves coalesced
    // wording and submit nonces; otherwise format the Shape-B envelope.
    const digest = rotation
        ? rotationPrompt(record.envelope)
        : (typeof record?.digest === 'string' ? record.digest : formatLocalWakeDigest(record?.envelope));
    const abortable = meta.addressType === 'webhookUrl' || ABORTABLE_ADAPTERS.has(adapter);

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error('local wake adapter requires positive adapterConfig.attemptTimeoutMs');
    }
    if (rotation && !digest) {
        return {outcome: 'failed', outcomeReason: 'session-rotate-without-prompt'}
    }

    const attempt = deliveryPromise.then(() => performDispatch({
        adapter,
        adapterConfig,
        digest,
        meta,
        record,
        signal: controller.signal,
        dependencies
    }));
    deliveryPromise = attempt.catch(() => {});

    let timer;
    const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
            controller.abort();
            if (adapter === 'acp-session') {
                resolve({outcome: 'deferred', outcomeReason: 'acp-session:attempt-timeout'});
                return;
            }
            resolve(abortable ? 'failed' : (rotation ? {
                outcome      : 'unknown',
                outcomeReason: ROTATION_ATTEMPT_TIMED_OUT,
                late         : attempt.catch(() => null)
            } : 'unknown'));
        }, timeoutMs);
    });

    try {
        return await Promise.race([attempt, timeout]);
    } catch (error) {
        // The SHARED boundary — every adapter's errors arrive here, not only osascript's. Discarding
        // the cause at this catch loses it for opencode-server, tmux, codex-app-server and the webhook
        // path alike, which is the same defect the osascript branch fixes one level down.
        return {outcome: 'failed', outcomeReason: String(error?.message || error?.code || 'adapter-error')}
    } finally {
        clearTimeout(timer);
    }
}

/**
 * @summary The most a skip's reason keeps of a host error, so a verbose message never bloats the record.
 * @type {Number}
 */
const SKIP_REASON_MAX_CHARS = 240;

/**
 * @summary A skip with its cause: the record's only account of why a wake or rotation never reached its seat.
 * The delivery projection reads skips as transparent, whatever they carry.
 * @param {String} outcomeReason
 * @returns {{outcome: 'skipped', outcomeReason: String}}
 * @private
 */
const skipped = outcomeReason => ({outcome: 'skipped', outcomeReason: outcomeReason.slice(0, SKIP_REASON_MAX_CHARS)});

/**
 * @summary Performs one adapter attempt after the global delivery owner is acquired.
 * @private
 */
async function performDispatch({adapter, adapterConfig, digest, meta, record, signal, dependencies}) {
    if (typeof dependencies.beforeDispatch === 'function') {
        const gate = await dependencies.beforeDispatch({adapter, meta, record});
        if (gate === false || gate?.allow === false) {
            return skipped(gate?.reason || 'before-dispatch-refused');
        }
    }

    const effects = {
        fetch           : globalThis.fetch,
        fs,
        getDefaultTarget: getDefaultInstanceTarget,
        homedir         : os.homedir,
        log             : console,
        now             : Date.now,
        platform        : process.platform,
        readHumanIdleMs,
        readProcessStartTime,
        readScreenLocked,
        readSeatLastRunModel,
        resolveGuiInstancePid,
        spawnAsync,
        ...dependencies
    };

    if (adapter === 'test') {
        effects.log.log?.(`[Wake Receiver Test Adapter] ${record.subscriptionId}: ${digest}`);
        return 'delivered';
    }
    if (adapter === 'test-fail') return 'failed';
    if (adapter === 'test-hang') {
        await new Promise(resolve => setTimeout(resolve, timeoutForTest(adapterConfig)));
        return 'delivered';
    }
    if (adapter === 'test-hang-abortable') {
        if (signal.aborted) throw new Error('test-hang-abortable adapter: aborted before dispatch');
        await new Promise((resolve, reject) => {
            signal.addEventListener(
                'abort',
                () => reject(new Error('test-hang-abortable adapter: aborted by attempt bound')),
                {once: true}
            );
        });
        return 'delivered';
    }
    // Only the osascript step can open a fresh session; any other transport would deliver the
    // rotation's prompt into the session it is meant to replace.
    if (isSessionRotation(record?.envelope) && adapter !== 'osascript') {
        return {outcome: 'failed', outcomeReason: `session-rotate-unsupported-adapter:${adapter}`}
    }
    if (meta.addressType === 'webhookUrl' && meta.instanceAddress) {
        await deliverWebhook({digest, effects, meta, record, signal});
        return 'delivered';
    }
    if (adapter === 'codex-app-server') {
        if (meta.appName !== 'Codex' || typeof adapterConfig.codexBinary !== 'string') return skipped('codex-app-server-unconfigured');
        await effects.spawnAsync(adapterConfig.codexBinary, ['debug', 'app-server', 'send-message-v2', digest]);
        return 'delivered';
    }
    if (adapter === 'acp-session') {
        return deliverAcpSession({adapterConfig, digest, effects, meta, record, signal});
    }
    if (adapter === 'opencode-server') {
        await deliverOpenCode({digest, effects, meta, record, signal});
        return 'delivered';
    }
    if (adapter === COURIER_ADAPTER) {
        return deliverClaudeCourier({digest, effects, meta, record});
    }
    if (adapter === 'kimi-server') {
        await deliverKimiServer({digest, effects, meta, signal});
        return 'delivered';
    }
    if (adapter === 'kimi-pull-bridge') {
        await deliverKimiPullBridge({digest, effects, meta, record});
        return 'delivered';
    }
    if (adapter === 'tmux') {
        const session = meta.addressType === 'tmuxSession'
            ? meta.instanceAddress
            : meta.tmuxSession;
        if (typeof session !== 'string' || session.length === 0) return skipped('tmux-session-missing');
        await effects.spawnAsync('tmux', ['send-keys', '-t', session, digest, 'C-m']);
        return 'delivered';
    }
    if (adapter === 'webhook') {
        await deliverWebhook({digest, effects, meta, record, signal});
        return 'delivered';
    }
    if (adapter === 'osascript') {
        return deliverOsascript({digest, effects, meta, record, signal});
    }
    if (!adapter) {
        return skipped('adapter-missing');
    }

    return skipped(`unknown-adapter:${adapter}`);
}

/**
 * @summary Hands a formatted wake digest, seat, and session over loopback to the Fleet host service
 * with the receiver's exact-body HMAC-SHA256 signature.
 *
 * Maps host outcomes directly into the receiver's durable vocabulary: `200 delivered` resolves as
 * `'delivered'` (only after the agent accepted the prompt); `202`/`503` deferred outcomes and
 * transient transport or timeout faults return `{outcome: 'deferred', outcomeReason}` so the
 * receiver retains the waiting digest in `pending` across long turns, login waits, timeouts, and
 * host-service restarts; `401` and `409` refusals return `{outcome: 'failed', outcomeReason}` with
 * the host's explicit reason recorded on the receiver state.
 * @param {Object} options
 * @param {Object} options.adapterConfig
 * @param {String} options.digest
 * @param {Object} options.effects
 * @param {Object} options.meta
 * @param {Object} options.record
 * @param {AbortSignal} options.signal
 * @returns {Promise<'delivered'|{outcome: 'deferred'|'failed'|'skipped', outcomeReason: String}>}
 * @private
 */
async function deliverAcpSession({adapterConfig, digest, effects, meta, record, signal}) {
    const
        acpConfig = adapterConfig?.acpSession && typeof adapterConfig.acpSession === 'object' ? adapterConfig.acpSession : {},
        hostUrl   = acpConfig.hostUrl ?? meta.hostUrl,
        seatId    = acpConfig.seatId ?? meta.seatId,
        sessionId = acpConfig.sessionId !== undefined ? acpConfig.sessionId : (meta.sessionId ?? null);

    if (typeof hostUrl !== 'string' || hostUrl.trim().length === 0) {
        return skipped('acp-session-host-url-missing');
    }

    let url;

    try {
        url = new URL(hostUrl);
    } catch {
        return {outcome: 'failed', outcomeReason: 'acp-session:invalid-host-url'};
    }

    if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) {
        return {outcome: 'failed', outcomeReason: 'acp-session:non-loopback-host-url'};
    }

    if (typeof seatId !== 'string' || seatId.trim().length === 0) {
        return skipped('acp-session-seat-id-missing');
    }

    const
        subscriptionId = record?.subscriptionId || record?.envelope?.subscriptionId || '',
        deliveryId     = record?.recordKey || record?.envelope?.eventId || '',
        eventId        = record?.envelope?.eventId || deliveryId,
        payload        = {
            agentIdentity    : record?.route?.agentIdentity ?? record?.envelope?.agentIdentity ?? null,
            deliveryId,
            digest,
            eventId,
            seatId           : seatId.trim(),
            sessionId        : typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null,
            subscriptionId,
            waitForAcceptance: acpConfig.waitForAcceptance === true,
            ...(Number.isFinite(acpConfig.waitMs) && acpConfig.waitMs >= 0 ? {waitMs: acpConfig.waitMs} : {})
        },
        rawBody = Buffer.from(JSON.stringify(payload), 'utf8');

    let signature = '';

    if (typeof effects.signPayload === 'function') {
        signature = String(effects.signPayload(rawBody) || '');
    } else if (typeof effects.signingKey === 'string' && effects.signingKey.length > 0) {
        signature = crypto.createHmac('sha256', effects.signingKey).update(rawBody).digest('hex');
    }

    if (!signature) {
        return {outcome: 'failed', outcomeReason: 'acp-session:missing-signing-key'};
    }

    let response;

    try {
        response = await effects.fetch(url.href, {
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-delivery-id'    : deliveryId,
                'x-neo-wake-event-id'       : eventId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : signature,
                'x-neo-wake-subscription-id': subscriptionId
            },
            body    : rawBody,
            redirect: 'error',
            signal
        });
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
            return {outcome: 'deferred', outcomeReason: 'acp-session:attempt-timeout'};
        }
        return {outcome: 'deferred', outcomeReason: 'acp-session:host-unavailable'};
    }

    let body = null;

    try {
        body = await response.json();
    } catch {
        body = null;
    }

    if (response.status === 200 && body?.status === 'delivered') {
        return 'delivered';
    }

    if (response.status === 202 || response.status === 503 || body?.status === 'deferred') {
        return {outcome: 'deferred', outcomeReason: `acp-session:${body?.reason || `http-${response.status}`}`};
    }

    if (response.status === 401) {
        return {outcome: 'failed', outcomeReason: `acp-session:${body?.error || 'invalid-signature'}`};
    }

    if (response.status === 409) {
        return {outcome: 'failed', outcomeReason: `acp-session:${body?.reason || 'refused'}`};
    }

    return {outcome: 'failed', outcomeReason: `acp-session:${body?.reason || body?.error || `http-${response.status}`}`};
}

/**
 * @summary Delivers into one live OpenCode session using its 0600 loopback envelope.
 * @private
 */
async function deliverOpenCode({digest, effects, meta, record, signal}) {
    const envelopePath = meta.envelopePath
        || path.join(effects.homedir(), '.local', 'share', 'opencode', 'wake-envelope.json');
    const first = await readOpenCodeEnvelope(effects, envelopePath);

    // Before the first POST, never after: the point is that no request is issued against a session
    // this wake does not own.
    assertOpenCodeEnvelopeOwner(first, record);

    try {
        await postOpenCodeDigest(effects, first, digest, signal);
    } catch (error) {
        if (!isConnectionRefused(error) || signal.aborted) throw error;

        effects.log.warn?.(`[Wake Receiver] opencode-server target refused connection for ${record.subscriptionId}; re-reading the authoritative envelope once.`);
        await new Promise(resolve => setTimeout(resolve, OPENCODE_REBIND_SETTLE_MS));

        const rebound = await readOpenCodeEnvelope(effects, envelopePath);

        // Re-checked rather than assumed: a rebind re-reads the file, and the seat that rewrote it
        // in between is exactly the case this guard exists for. The tuple check below compares the
        // envelope against ITSELF across the retry and cannot see an owner change.
        assertOpenCodeEnvelopeOwner(rebound, record);

        if (
            rebound.sessionId !== first.sessionId ||
            rebound.projectId !== first.projectId ||
            rebound.directory !== first.directory
        ) {
            throw new Error('opencode-server authority tuple changed during coordinate rebind; refusing session retarget');
        }
        if (
            rebound.hostname === first.hostname &&
            rebound.port === first.port &&
            rebound.username === first.username &&
            rebound.password === first.password
        ) {
            const unchanged = new Error('opencode-server coordinates did not change after connection refusal');
            unchanged.code  = 'ECONNREFUSED';
            throw unchanged;
        }

        await postOpenCodeDigest(effects, rebound, digest, signal);
    }
}

/**
 * The OpenCode seat envelope's required string fields, beside the integer `port`. The reader below
 * validates against this list, and both producers (the seat-config boot hook and the OpenCode plant)
 * are pinned to it by `opencodeSeatEnvelopeParity.spec.mjs`, because the plant runs outside this repo
 * and cannot import it. This envelope carries no owner epoch: `pid` / `pidStartedAt` belong to the
 * kimi-pull-bridge envelope `consumeWakeOutbox.mjs` reads.
 * @type {String[]}
 */
export const OPENCODE_SEAT_ENVELOPE_FIELDS = Object.freeze(['agentIdentity', 'hostname', 'sessionId', 'projectId', 'directory', 'username', 'password']);

/**
 * @summary Reads and validates the OpenCode seat envelope used as route authority.
 * @private
 */
async function readOpenCodeEnvelope(effects, envelopePath) {
    const envelope                                                                             = await readJson(effects.fs, envelopePath, 'opencode-server seat envelope');
    const {agentIdentity, hostname, port, sessionId, projectId, directory, username, password} = envelope;

    for (const key of OPENCODE_SEAT_ENVELOPE_FIELDS) {
        if (typeof envelope[key] !== 'string' || envelope[key].length === 0) {
            throw new Error(`opencode-server envelope requires '${key}'`);
        }
    }
    if (!path.isAbsolute(directory)) throw new Error('opencode-server envelope requires an absolute directory');
    if (!validPort(port)) throw new Error('opencode-server envelope requires a valid port');
    if (!isLoopbackHost(hostname)) throw new Error('opencode-server envelope requires loopback');

    return {agentIdentity, hostname, port, sessionId, projectId, directory, username, password};
}

/**
 * @summary Refuses an OpenCode envelope written by a different seat.
 *
 * The envelope path is per-seat BY DESIGN — the generated boot hook writes
 * `<XDG_DATA_HOME>/opencode/wake-envelope.json`. Two seats sharing one `HOME` with no per-seat
 * `XDG_DATA_HOME` resolve to the SAME file, and then whichever seat booted last silently owns wake
 * delivery for every OpenCode seat on that host. Nothing on the path noticed, because the reader
 * above validated six coordinate fields and never the owner.
 *
 * `deliverKimiPullBridge` already performs exactly this check against `record.route.agentIdentity`;
 * the OpenCode adapter is the sibling that was missing it, so this restores a contract the file
 * already keeps rather than introducing a new one.
 *
 * Fail CLOSED. A wake is a turn-creation primitive, not a notification, so a misdelivered one does
 * not merely surface in the wrong place — it starts a turn on somebody else's lane. Queued beats
 * delivered-to-the-wrong-seat.
 *
 * @param {Object} envelope Already-validated envelope.
 * @param {Object} record   Durable receiver record, carrying the route's target identity.
 * @private
 */
function assertOpenCodeEnvelopeOwner(envelope, record) {
    const expected = record?.route?.agentIdentity;

    if (typeof expected === 'string' && expected.length > 0 && envelope.agentIdentity !== expected) {
        throw new Error('opencode-server envelope does not match the configured seat owner');
    }
}

/**
 * @summary Posts one digest against already-validated OpenCode coordinates.
 * @private
 */
async function postOpenCodeDigest(effects, envelope, digest, signal) {
    const {hostname, port, sessionId, username, password} = envelope;
    const deliverySignal                                  = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const response                                        = await effects.fetch(
        `http://${hostname}:${port}/session/${encodeURIComponent(sessionId)}/prompt_async`,
        {
            method : 'POST',
            headers: {
                'content-type' : 'application/json',
                'authorization': 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
            },
            body    : JSON.stringify({parts: [{type: 'text', text: digest}]}),
            redirect: 'error',
            signal  : deliverySignal
        }
    );

    if (response.status !== 204) {
        throw openCodePromptRefusal(response.status);
    }
}

/**
 * @summary The error a `prompt_async` answer other than 204 becomes, for this adapter and the wake
 * daemon's alike. A 404 is named: the server answered, but has no session by the id the envelope
 * carries, so the coordinates are stale (the seat ended or replaced that session). That is the same
 * class as a connection refusal whose coordinates never changed, and no retry fixes it either: the
 * route never retargets another session on its own. Any other status keeps its plain reading.
 * @param {Number} status
 * @returns {Error}
 */
export function openCodePromptRefusal(status) {
    return new Error(status === 404
        ? 'opencode-server coordinates are stale: the server has no session by the id the envelope names (HTTP 404)'
        : `opencode-server prompt_async expected HTTP 204, received ${status}`)
}

/**
 * @summary True only when transport coordinates refused the connection.
 * @private
 */
function isConnectionRefused(error) {
    return error?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNREFUSED';
}

/**
 * @summary Delivers into one live Kimi session through its loopback server.
 * @private
 */
async function deliverKimiServer({digest, effects, meta, signal}) {
    const envelopePath     = meta.envelopePath || path.join(effects.homedir(), '.kimi-code', 'wake-envelope.json');
    const tokenPath        = meta.tokenPath    || path.join(effects.homedir(), '.kimi-code', 'server.token');
    const envelope         = await readJson(effects.fs, envelopePath, 'kimi-server wake envelope');
    const {sessionId, cwd} = envelope;

    if (typeof sessionId !== 'string' || typeof cwd !== 'string' || (meta.cwd && meta.cwd !== cwd)) {
        throw new Error('kimi-server envelope does not match the configured seat');
    }

    const {host, port} = await resolveKimiCoordinates(effects, meta);
    const token        = String(await effects.fs.readFile(tokenPath, 'utf8')).trim();

    if (!isLoopbackHost(host) || !validPort(port) || token.length === 0) {
        throw new Error('kimi-server has invalid loopback coordinates or token');
    }

    const deliverySignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const response       = await effects.fetch(
        `http://${host}:${port}/api/v1/sessions/${encodeURIComponent(sessionId)}/prompts`,
        {
            method  : 'POST',
            headers : {'content-type': 'application/json', 'authorization': `Bearer ${token}`},
            body    : JSON.stringify({content: [{type: 'text', text: digest}]}),
            redirect: 'error',
            signal  : deliverySignal
        }
    );
    if (response.status !== 200) {
        throw new Error(`kimi-server submitPrompt expected HTTP 200, received ${response.status}`);
    }
    const body = await response.json();
    if (body?.code !== 0) {
        throw new Error(`kimi-server submitPrompt expected code 0, received ${JSON.stringify(body?.code ?? null)}`);
    }
}

/**
 * @summary Resolves one unambiguous live Kimi loopback coordinate source.
 * @private
 */
async function resolveKimiCoordinates(effects, meta) {
    if (meta.lockPath) {
        return readJson(effects.fs, meta.lockPath, 'kimi-server lock override');
    }

    const legacyPath = path.join(effects.homedir(), '.kimi-code', 'server', 'lock');
    try {
        return await readJson(effects.fs, legacyPath, 'kimi-server legacy lock');
    } catch {
        // v0.28+ has no legacy lock.
    }

    const instancesDir = path.join(effects.homedir(), '.kimi-code', 'server', 'instances');
    const live         = [];

    for (const entry of await effects.fs.readdir(instancesDir)) {
        if (!entry.endsWith('.json')) continue;
        try {
            const candidate = await readJson(effects.fs, path.join(instancesDir, entry), 'kimi-server instance');
            if (Number.isInteger(candidate.pid) && isProcessAlive(candidate.pid)) live.push(candidate);
        } catch {
            // Malformed/stale candidates are not coordinate authority.
        }
    }

    if (live.length !== 1) {
        throw new Error(`kimi-server requires exactly one live instance, found ${live.length}`);
    }
    return live[0];
}

/**
 * @summary Queues a pull-bridge wake under the existing strict outbox lock.
 * @private
 */
async function deliverKimiPullBridge({digest, effects, meta, record}) {
    const envelopePath                                                     = meta.envelopePath || path.join(effects.homedir(), '.kimi-code', 'wake-envelope.json');
    const outboxPath                                                       = path.resolve(meta.outboxPath || path.join(effects.homedir(), '.kimi-code', 'wake-outbox.jsonl'));
    const envelope                                                         = await readJson(effects.fs, envelopePath, 'kimi-pull-bridge wake envelope');
    const {agentIdentity, sessionId, cwd, pid: processEpoch, pidStartedAt} = envelope;

    if (agentIdentity !== record.route.agentIdentity ||
        typeof sessionId !== 'string' ||
        typeof cwd !== 'string' ||
        !Number.isInteger(processEpoch) ||
        typeof pidStartedAt !== 'string' ||
        (meta.cwd && meta.cwd !== cwd)
    ) {
        throw new Error('kimi-pull-bridge envelope does not match the configured seat owner');
    }
    if (!isProcessAlive(processEpoch) || readProcessStartTime(processEpoch) !== pidStartedAt) {
        throw new Error('kimi-pull-bridge envelope names a stale owner process');
    }

    const seatDir      = path.dirname(path.resolve(envelopePath));
    const realSeatDir  = await effects.fs.realpath(seatDir);
    const outboxParent = path.dirname(outboxPath);

    if (!outboxPath.startsWith(seatDir + path.sep) && !outboxPath.startsWith(realSeatDir + path.sep)) {
        throw new Error('kimi-pull-bridge outbox escapes the seat authority');
    }
    await effects.fs.ensureDir(outboxParent, {mode: 0o700});
    const realParent = await effects.fs.realpath(outboxParent);
    if (realParent !== realSeatDir && !realParent.startsWith(realSeatDir + path.sep)) {
        throw new Error('kimi-pull-bridge outbox resolves outside the seat authority');
    }
    if (await effects.fs.pathExists(outboxPath)) {
        if ((await effects.fs.lstat(outboxPath)).isSymbolicLink()) {
            throw new Error('kimi-pull-bridge refuses a symbolic-link outbox');
        }
        await effects.fs.chmod(outboxPath, 0o600);
    }

    const entry = {
        wakeId        : record.recordKey.slice(0, 16),
        subscriptionId: record.subscriptionId,
        agentIdentity,
        sessionId,
        processEpoch,
        pidStartedAt,
        digest,
        writtenAt     : new Date().toISOString()
    };

    await withOutboxLock(outboxPath, () =>
        effects.fs.appendFile(outboxPath, JSON.stringify(entry) + '\n', {mode: 0o600})
    );
}

/**
 * @summary Delivers through a configured loopback webhook adapter.
 * @private
 */
async function deliverWebhook({digest, effects, meta, record, signal}) {
    const url = new URL(meta.instanceAddress || meta.url || '');
    if (!isLoopbackHost(url.hostname)) throw new Error('local webhook adapter requires loopback');

    const payload  = record?.subscriptionId ? {subscriptionId: record.subscriptionId, digest} : {digest};
    const response = await effects.fetch(url, {
        method : 'POST',
        headers: {'content-type': 'application/json'},
        body   : JSON.stringify(payload),
        signal
    });
    if (!response.ok) throw new Error(`local webhook adapter failed with HTTP ${response.status}`);
}

/**
 * @summary The instance a GUI route addresses, from its metadata with the harness defaults applied.
 * @param {Object} meta
 * @returns {{addressType: String|null, instanceAddress: String|null}}
 * @private
 */
function guiAddressOf({addressType, instanceAddress, userDataDir}) {
    const type = addressType || (userDataDir ? 'userDataDir' : null);

    return {addressType: type, instanceAddress: instanceAddress || (type === 'userDataDir' ? userDataDir : null)}
}

/**
 * @summary Resolves the pid of the one instance a GUI route addresses; an instance it cannot name throws.
 * @param {Object} meta The route's metadata with the harness defaults applied.
 * @param {Object} effects
 * @returns {Promise<Number>}
 * @private
 */
const resolveAddressedPid = (meta, effects) => effects.resolveGuiInstancePid({
    ...guiAddressOf(meta),
    deploymentMode: 'local',
    target        : 'wake receiver',
    appName       : meta.appName
});

/**
 * @summary Finds the app a rotation types into, or `null` while there is none: the seat's app is closed, or it
 * started less than {@link ROTATION_APP_SETTLE_MS} ago and takes no input yet.
 *
 * The adapter asks it for each attempt, and the receiver before one, so a rotation that waits for its app is
 * neither claimed nor rewritten meanwhile.
 *
 * @param {Object} record The rotation's receiver record.
 * @param {Object} [effects] Injectable `{now, readProcessStartTime, resolveGuiInstancePid}`.
 * @returns {Promise<Number|null>} The app's pid. Any other reason not to find it throws.
 */
export async function findRotationApp(record, effects = {now: Date.now, readProcessStartTime, resolveGuiInstancePid}) {
    let pid;

    try {
        pid = await resolveAddressedPid(applyHarnessMetadataDefaults(record.route.harnessTargetMetadata), effects)
    } catch (error) {
        if (error?.code === INSTANCE_NOT_RUNNING) return null;
        throw error
    }

    // an unreadable start is NaN, which is never too young
    return effects.now() - Date.parse(`${effects.readProcessStartTime(pid)} UTC`) < ROTATION_APP_SETTLE_MS ? null : pid
}

/**
 * @summary Delivers through the existing draft-preserving, frontmost-verified macOS path.
 * @private
 */
async function deliverOsascript({digest, effects, meta, record, signal}) {
    if (effects.platform !== 'darwin') return skipped(`osascript-needs-darwin:${effects.platform}`);

    const resolvedMeta = applyHarnessMetadataDefaults(meta);
    const appName      = resolvedMeta.appName;
    const rotation     = isSessionRotation(record?.envelope);

    // A rotation opens a session in one seat's window and submits a prompt there. Only Claude Desktop
    // uses osascript for session/rotate (Antigravity rotates natively via primary-session). A2A
    // wake/digest typing is retired for Antigravity, Claude, and Codex; only OpenCode remains here
    // until evaluated separately.
    if (rotation) {
        if (!resolvedMeta.freshSessionShortcut) {
            return {outcome: 'failed', outcomeReason: `session-rotate-without-fresh-session-shortcut:${appName}`}
        }
        if (appName !== 'Claude') {
            return {outcome: 'failed', outcomeReason: `session-rotate-unsupported-app:${appName}`}
        }
    } else if (['Antigravity', 'Claude', 'Codex'].includes(appName)) {
        return skipped(`osascript-wake-retired:${appName}`);
    } else if (appName !== 'OpenCode') {
        return skipped(`osascript-unsupported-app:${appName}`);
    }

    let   instancePid                    = null;
    const {addressType, instanceAddress} = guiAddressOf(resolvedMeta);

    if (rotation && addressType !== 'pid' && addressType !== 'userDataDir') {
        return {outcome: 'failed', outcomeReason: 'session-rotate-requires-addressed-instance'}
    }
    if (rotation && !signal?.aborted) {
        const earlyGuard = effects.rotationGuard?.();
        if (earlyGuard === ROTATION_TIMEOUT_CONFIRMED_DELIVERED) return {outcome: 'delivered', outcomeReason: earlyGuard};
        if (earlyGuard === ROTATION_ATTEMPT_TIMED_OUT) return {outcome: 'unknown', outcomeReason: earlyGuard};
        if (earlyGuard === ROTATION_SUPERSEDED) return {outcome: 'failed', outcomeReason: earlyGuard};
    }

    if (addressType === 'pid' || addressType === 'userDataDir') {
        try {
            instancePid = await (rotation ? findRotationApp(record, effects) : resolveAddressedPid(resolvedMeta, effects));
        } catch (error) {
            // the resolver names why it found no instance; that sentence is the whole diagnosis
            return skipped(`instance-unresolved: ${error?.message || error}`);
        }

        if (rotation && instancePid === null) return {outcome: 'deferred', outcomeReason: ROTATION_APP_CLOSED};
    } else {
        const target = await effects.getDefaultTarget({appName});
        if (['ambiguous', 'probe-failed'].includes(target.status)) return skipped(`default-target-${target.status}:${appName}`);
        instancePid = target.pid;
    }

    // The human-input read comes last, after every awaited preparation: a quiet reading taken before
    // the pid lookup can be stale by the first keystroke.
    if (rotation) {
        const humanInput = evaluateHumanInput(await effects.readHumanIdleMs());

        if (humanInput.action === 'defer') {
            return {outcome: 'deferred', outcomeReason: humanInput.reason}
        }

        // The lock is read at the same boundary: one that engaged while the pid or idle read ran
        // keeps the front from every window, so the rotation waits for the unlock instead of activating.
        if (effects.readScreenLocked?.() === true) {
            return {outcome: 'deferred', outcomeReason: ROTATION_SCREEN_LOCKED}
        }

        // The fence at the effect, after the last await: an attempt the receiver stopped waiting for, a
        // deadline crossed while the pid or idle read ran, or a seat another session claimed since
        // (the receiver's `rotationGuard`) opens no session. The script re-checks both before Cmd+N.
        if (signal?.aborted) return {outcome: 'failed', outcomeReason: ROTATION_ABORTED};
        const guardVeto = effects.rotationGuard?.() || null;
        if (guardVeto === ROTATION_TIMEOUT_CONFIRMED_DELIVERED) return {outcome: 'delivered', outcomeReason: guardVeto};
        if (guardVeto === ROTATION_ATTEMPT_TIMED_OUT) return {outcome: 'unknown', outcomeReason: guardVeto};
        const veto = isRotationExpired(record, effects.now()) ? ROTATION_EXPIRED : guardVeto;
        if (veto) return {outcome: 'failed', outcomeReason: veto}
    }

    const args = buildOsascriptArgs({
        appName,
        digest,
        focusSeedKey        : resolvedMeta.focusSeedKey,
        focusSeedSequence   : resolvedMeta.focusSeedSequence,
        freshSessionShortcut: rotation ? resolvedMeta.freshSessionShortcut : null,
        // An absolute cutoff, so a child process that starts late cannot move it.
        freshSessionCutoffSec: rotation ? Math.floor(rotationDeadline(record) / 1000) : null,
        freshSessionHolder   : rotation ? effects.rotationHolder || null : null,
        // The fresh session opens on the account's last pick; the seat continues on the model it last ran.
        freshSessionModel    : rotation && appName === 'Claude' && addressType === 'userDataDir'
            ? effects.readSeatLastRunModel?.(instanceAddress) ?? null
            : null,
        instancePid,
        tabShortcut          : resolvedMeta.tabShortcut
    });
    const outcome = await spawnOsascriptOnce(effects, args, record.subscriptionId);

    if (outcome === 'delivered') {
        if (effects.stateDir) {
            await reconcileSystemEventsRelaunchReceipt({
                effects,
                stateDir      : effects.stateDir,
                subscriptionId: record.subscriptionId
            });
        }
        return outcome;
    }

    if (outcome?.outcome === 'failed' && isPreActivationSystemEventsFailure(outcome.outcomeReason)) {
        const recovery = await recoverStuckSystemEvents({
            effects,
            reason        : outcome.outcomeReason,
            stateDir      : effects.stateDir,
            subscriptionId: record.subscriptionId
        });

        if (recovery.outcome.outcome === 'deferred') {
            return recovery.outcome;
        }

        // Pre-activation failures opened no session: a rotation defers on a non-stuck host
        // (bounded in receiver.mjs) instead of failing on its first attempt, while a cap-exhausted
        // stuck host fails immediately so it never spins until holdUntil.
        if (rotation && !recovery.capExhausted) {
            return {outcome: 'deferred', outcomeReason: SYSTEM_EVENTS_UNAVAILABLE};
        }

        return recovery.outcome;
    }

    // A rotation whose window lost the front before the prompt's Return started no session, so it may try again
    // from the top (`ROTATION_MAX_ACTIVATION_LOSSES`). A lock that took the front waits as a lock does.
    if (rotation && outcome?.outcome === 'failed' && isPreSessionFailure(outcome.outcomeReason)) {
        return {outcome: 'deferred', outcomeReason: effects.readScreenLocked?.() === true ? ROTATION_SCREEN_LOCKED : ROTATION_ACTIVATION_LOST}
    }

    return outcome;
}

/**
 * @summary AppleScript lines binding `targetProcess` to the seat we are delivering to, by IDENTITY.
 *
 * Every keystroke block used to open with `first application process whose frontmost is true` — a
 * second, independent read taken *after* `assertTargetFrontmost` had already approved the target.
 * The check proved the target held focus; the next statement discarded that and asked the system
 * again, so the payload went wherever focus had drifted to by then. With the 0.2s–1.0s delays in
 * the sequences below, focus has hundreds of milliseconds to move WHILE text is being typed.
 *
 * That is why a misrouted wake could report success. Losing focus BEFORE a check aborts loudly —
 * the `Target app lost frontmost status` errors in the receiver log are that guard working. Losing
 * it AFTER a check raised nothing at all: one seat's wake was typed into another seat's window, and
 * on the restore path the OPERATOR'S OWN recovered draft was pasted into whichever window had taken
 * focus. The check was never the weak part; discarding its result one line later was.
 *
 * Resolution follows the same precedence the assertion uses — pid, then bundle id, then name — so a
 * route that identifies its target one way is delivered to the target identified the same way.
 *
 * @param {String} indent AppleScript indentation for the emitted block.
 * @returns {String[]} `osascript` argv fragments.
 * @private
 */
function resolveTargetProcessLines(indent, addressedProcess = false) {
    if (addressedProcess) return ['-e', `${indent}tell application process id targetAutomationId`];
    return [
        '-e', `${indent}if targetBundleId is not "" then`,
        '-e', `${indent}  set targetProcess to first application process whose bundle identifier is targetBundleId`,
        '-e', `${indent}else`,
        '-e', `${indent}  set targetProcess to first application process whose name is targetAppName`,
        '-e', `${indent}end if`,
        '-e', `${indent}tell targetProcess`
    ]
}

/**
 * @summary Resolve a GUI seat's Unix PID to System Events' unique process id before any input mutation.
 * A filtered process result (`first application process whose unix id is ...`) serializes to a
 * name-based reference and aliases a second instance of Antigravity, Claude, or Codex back to the
 * first. Keep the numeric automation id instead, and recheck its Unix PID before using it.
 * @param {String} [indent='  '] AppleScript indentation for the emitted block.
 * @returns {String[]} `osascript` argv fragments.
 */
export function processAutomationIdLines(indent = '  ') {
    return [
        '-e', `${indent}set targetAutomationId to ""`,
        '-e', `${indent}try`,
        '-e', `${indent}  tell application "System Events"`,
        '-e', `${indent}    repeat with candidate in application processes`,
        '-e', `${indent}      if ((unix id of candidate) as string) is targetProcessId then`,
        '-e', `${indent}        set targetAutomationId to id of candidate`,
        '-e', `${indent}        exit repeat`,
        '-e', `${indent}      end if`,
        '-e', `${indent}    end repeat`,
        '-e', `${indent}    if targetAutomationId is "" then error "Exact target process missing"`,
        '-e', `${indent}    if ((unix id of application process id targetAutomationId) as string) is not targetProcessId then error "Exact target process changed"`,
        '-e', `${indent}  end tell`,
        '-e', `${indent}on error errMsg number errNum`,
        '-e', `${indent}  if errMsg is "Exact target process missing" or errMsg is "Exact target process changed" then error errMsg number errNum`,
        '-e', `${indent}  error "${SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION}: " & errMsg & " (" & errNum & ")"`,
        '-e', `${indent}end try`
    ];
}

/**
 * @summary Builds the draft-preserving AppleScript argument vector.
 *
 * With a `freshSessionShortcut`, the step after the tab switch opens a new session in the target
 * window, so the prompt clear, paste and submit that follow land in that session's empty composer.
 * Without one, the vector is the wake delivery, unchanged.
 *
 * @param {Object} options
 * @param {String} options.appName Canonical harness application name.
 * @param {String} options.digest The text pasted and submitted.
 * @param {String} [options.focusSeedKey] Key typed to seat focus in the composer.
 * @param {String} [options.focusSeedSequence] Named focus-seed sequence (`r-undo`).
 * @param {String|null} [options.freshSessionShortcut] Command-key shortcut that opens a fresh session.
 * @param {Number|null} [options.freshSessionCutoffSec] The rotation's absolute cutoff in Unix seconds: the
 *   script reads the clock right before Cmd+N, after the holder check, and refuses the keystroke at or past
 *   it. An absolute time, because a duration would restart when a slow child process starts.
 * @param {{path: String, sessionId: String|null}|null} [options.freshSessionHolder] The seat holder's record and
 *   the session that held it at the rotation's first attempt (`null`: no record then). The script re-reads the
 *   record right before Cmd+N and refuses the keystroke when another session holds the seat, when the
 *   record cannot be read, or when a record appeared where none was.
 * @param {String|null} [options.freshSessionModel] With a `freshSessionShortcut`, the seat's last-run model: the
 *   script types `/model <id>` and Return in the fresh session after the draft is cut, before the prompt is pasted.
 *   It cannot see whether the app accepted the id; the seat model guard blocks a first prompt on another family.
 * @param {Number|null} [options.instancePid] Resolved Unix PID when instance-addressed.
 * @param {String} [options.tabShortcut] Command-key shortcut for the harness tab.
 * @returns {String[]} `osascript` argv fragments ending with the digest.
 */
export function buildOsascriptArgs({appName, digest, focusSeedKey, focusSeedSequence, freshSessionShortcut = null, freshSessionCutoffSec = null, freshSessionHolder = null, freshSessionModel = null, instancePid, tabShortcut}) {
    const fencedFreshSession = Boolean(freshSessionShortcut) && Number.isFinite(freshSessionCutoffSec);
    const escapedAppName     = escapeAppleScript(appName);
    const targetPid          = instancePid ? String(instancePid) : '';
    const addressedProcess   = Boolean(instancePid);
    const appActivateLine    = addressedProcess
        ? '  tell application "System Events" to set frontmost of application process id targetAutomationId to true'
        : `  tell application "${escapedAppName}" to activate`;
    const args = [
        '-e', 'on assertTargetFrontmost(appName, targetBundleId, targetProcessId, targetAutomationId, phase)',
        '-e', '  tell application "System Events"',
        '-e', '    if targetAutomationId is not "" then',
        '-e', '      if ((unix id of application process id targetAutomationId) as string) is not targetProcessId then error "Exact target process changed " & phase',
        '-e', '      set currentPid to (unix id of (first application process whose frontmost is true)) as string',
        '-e', '      if currentPid is not targetProcessId then error "Target app lost frontmost status " & phase',
        '-e', '      return true',
        '-e', '    end if',
        '-e', '    set frontmostProcess to first application process whose frontmost is true',
        '-e', '    if targetBundleId is not "" then',
        '-e', '      set currentBundleId to ""',
        '-e', '      try',
        '-e', '        set currentBundleId to (bundle identifier of frontmostProcess) as string',
        '-e', '      end try',
        '-e', '      if currentBundleId is not targetBundleId then error "Target app lost frontmost status " & phase',
        '-e', '    else if (name of frontmostProcess) is not appName then',
        '-e', '      error "Target app lost frontmost status " & phase',
        '-e', '    end if',
        '-e', '  end tell',
        '-e', 'end assertTargetFrontmost',
        '-e', 'on run argv',
        '-e', '  set wakePayload to (item 1 of argv)',
        '-e', `  set targetAppName to "${escapedAppName}"`,
        '-e', '  set targetBundleId to ""',
        '-e', `  set targetProcessId to "${targetPid}"`,
        '-e', '  set targetAutomationId to ""',
        ...(addressedProcess ? processAutomationIdLines('  ') : [
            '-e', '  try',
            '-e', `    set targetBundleId to id of application "${escapedAppName}"`,
            '-e', '  end try',
            '-e', '  try',
            '-e', '    tell application "System Events" to get count of application processes',
            '-e', '  on error errMsg number errNum',
            '-e', `    error "${SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION}: " & errMsg & " (" & errNum & ")"`,
            '-e', '  end try'
        ]),
        '-e', '  try',
        '-e', '    set savedClipboard to the clipboard as string',
        '-e', '  on error',
        '-e', '    set savedClipboard to ""',
        '-e', '  end try',
        '-e', '  try',
        '-e', '  set targetRaised to false',
        '-e', '  repeat 12 times',
        '-e', appActivateLine,
        '-e', '    delay 0.25',
        '-e', '    try',
        '-e', '      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "after activation")',
        '-e', '      set targetRaised to true',
        '-e', '      exit repeat',
        '-e', '    end try',
        '-e', '  end repeat',
        '-e', '  if not targetRaised then my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "after activation")',
        '-e', '  tell application "System Events"',
        ...resolveTargetProcessLines('    ', addressedProcess)
    ];

    if (tabShortcut) {
        const shifted = String(tabShortcut).startsWith('shift+');
        const key     = shifted ? String(tabShortcut).slice(6) : String(tabShortcut);
        args.push('-e', shifted
            ? `      keystroke "${escapeAppleScript(key)}" using {command down, shift down}`
            : `      keystroke "${escapeAppleScript(key)}" using command down`);
        args.push('-e', '      delay 0.5');
    }
    if (freshSessionShortcut) {
        // The record also names the session a wake was delivered to, so only its `owner.sessionId` is compared.
        if (freshSessionHolder?.path && freshSessionHolder.sessionId) {
            args.push(
                '-e', `      tell current application to set rotationHolderNow to (do shell script "/usr/bin/plutil -extract owner.sessionId raw -o - " & quoted form of "${escapeAppleScript(freshSessionHolder.path)}")`,
                '-e', `      if rotationHolderNow is not "${escapeAppleScript(freshSessionHolder.sessionId)}" then error "Seat holder changed before the fresh session"`
            );
        } else if (freshSessionHolder?.path) {
            // No holder at the first attempt: the record must still be absent, so a session opened since is seen.
            args.push(
                '-e', `      tell current application to set rotationHolderNow to (do shell script "test -e " & quoted form of "${escapeAppleScript(freshSessionHolder.path)}" & " && echo present || true")`,
                '-e', '      if rotationHolderNow is not "" then error "Seat holder appeared before the fresh session"'
            );
        }
        // The front is asserted again, since a lock can engage between the activation and here; the clock is
        // read last, so neither the child's start nor the holder read can carry the keystroke past the cutoff.
        if (fencedFreshSession) {
            args.push(
                '-e', '      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before fresh session")',
                '-e', '      tell current application to set rotationNow to ((do shell script "/bin/date +%s") as integer)',
                '-e', `      if rotationNow >= ${Math.floor(freshSessionCutoffSec)} then error "Rotation deadline passed before the fresh session"`
            );
        }
        args.push('-e', `      keystroke "${escapeAppleScript(freshSessionShortcut)}" using command down`);
        // The new session's composer renders before it takes input. A click during the wait moves the front.
        args.push(
            '-e', '      delay 1.5',
            '-e', '      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "after fresh session")'
        );
    }
    if (focusSeedSequence === 'r-undo') {
        args.push('-e', '      keystroke "r"', '-e', '      delay 0.2', '-e', '      keystroke "z" using command down', '-e', '      delay 0.2');
    } else if (focusSeedKey) {
        args.push('-e', focusSeedKey === 'space' || focusSeedKey === ' '
            ? '      key code 49'
            : `      keystroke "${escapeAppleScript(focusSeedKey)}"`);
        args.push('-e', '      delay 0.2');
    }
    // Typed after the draft is cut and before the prompt is pasted: the composer is empty, so the command's
    // Return submits nothing of the person's.
    const modelCommandLines = freshSessionShortcut && freshSessionModel ? [
        '-e', '      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before model command")',
        '-e', `      keystroke "/model ${escapeAppleScript(freshSessionModel)}"`,
        '-e', '      delay 0.3',
        '-e', '      key code 36',
        '-e', '      delay 1.5',
        '-e', '      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "after model command")'
    ] : [];

    args.push(
        '-e', '      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before prompt clear")',
        '-e', '      set the clipboard to ""',
        '-e', '      keystroke "a" using command down',
        '-e', '      delay 0.2',
        '-e', '      keystroke "x" using command down',
        '-e', '      delay 0.2',
        '-e', '    end tell',
        '-e', '  end tell',
        '-e', '  try',
        '-e', '    set userInput to the clipboard as string',
        '-e', '  on error',
        '-e', '    set userInput to ""',
        '-e', '  end try',
        '-e', '  my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before wake clipboard set")',
        '-e', '  set the clipboard to wakePayload',
        '-e', '  delay 0.2',
        '-e', '  my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before wake paste")',
        '-e', '  tell application "System Events"',
        ...resolveTargetProcessLines('    ', addressedProcess),
        ...modelCommandLines,
        '-e', '      keystroke "v" using command down',
        '-e', '      delay 0.5',
        '-e', '      key code 36',
        '-e', '      delay 1.0',
        '-e', '    end tell',
        '-e', '  end tell',
        '-e', '  if userInput is not "" then',
        '-e', '    my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before user input restore clipboard set")',
        '-e', '    set the clipboard to userInput',
        '-e', '    delay 0.2',
        '-e', '    my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before user input restore paste")',
        '-e', '    tell application "System Events"',
        ...resolveTargetProcessLines('      ', addressedProcess),
        '-e', '        keystroke "v" using command down',
        '-e', '      end tell',
        '-e', '    end tell',
        '-e', '  end if',
        '-e', '  delay 0.5',
        '-e', '  set the clipboard to savedClipboard',
        '-e', '  on error errMsg',
        '-e', '    set the clipboard to savedClipboard',
        '-e', '    error errMsg',
        '-e', '  end try',
        '-e', 'end run',
        digest
    );
    return args;
}

/**
 * @summary Delivers the osascript payload exactly once, then reports what the dispatch did.
 *
 * **`delivered` means the script was dispatched and exited cleanly. It does not mean a turn
 * started.** A digest can reach the prompt field, the script can exit 0, and the seat can still
 * need a human to press Return; this harness has no Accessibility consent (`-25211`) and so has
 * no turn-start oracle. A record reading `delivered` is evidence of dispatch, and any stronger
 * reading of it belongs to the reader, not to the script.
 *
 * There is deliberately no retry, and the reason is a ruling rather than a diagnosis: on
 * 2026-09-28 the operator's simplification read was that the machinery was more dangerous than
 * the failure it guarded against, and that stands on its own. The stronger claim — that a retry
 * *caused* the stranded-payload failure — is **not** established: it is the hypothesis that
 * motivated the removal, and this PR found a no-retry path still fails intermittently (one wake
 * started a turn, the very next did not).
 *
 * The hypothesis, recorded because it is what the removal was aimed at: the script pastes into
 * the prompt field and only afterwards reaches steps that can abort, so a retried attempt can
 * leave attempt N's text sitting in the field while attempt N+1 aborts at an earlier guard. The
 * human-visible result is "the message is in my prompt but nothing happened", with no error to
 * explain it. **Untested on this path.**
 *
 * The guards that gate *typing* are unchanged and remain load-bearing — they are what stops a
 * wake being pasted into a different seat's window. What is removed is the post-paste retry
 * machinery. A keystroke landing in the text field is evidence that the *paste* landed, and
 * nothing more: the submit keystroke sits after it, and this function cannot know whether that
 * one took.
 *
 * One classification is deliberately kept, and it is about the script rather than the outcome.
 * A failure raised at a *post-submit* guard (the user-input restore path) still counts as
 * `delivered`, because `key code 36` has already been SENT by that point — sending it is a fact
 * about the script's progress, and reporting a later cleanup failure as a delivery failure would
 * hide real dispatches. It still does not assert a turn.
 *
 * @param {Object} effects Injected effect surface (`spawnAsync`, `log`).
 * @param {String[]} args `osascript` argv.
 * @param {String} subscriptionId Subscription id, for the failure log line.
 * @returns {Promise<String|{outcome: String, outcomeReason: String}>} `delivered`, or a failure with its reason.
 * @private
 */
async function spawnOsascriptOnce(effects, args, subscriptionId) {
    try {
        await effects.spawnAsync('osascript', args);
        return 'delivered'
    } catch (error) {
        // The captured stderr is the only in-band account of WHY this failed — a TCC denial, a
        // missing target process, a script error. Reporting the id alone leaves an operator with
        // a confident line and no cause, which is harder to notice than silence. Carried on the
        // record too: a receiver under launchd writes stdout where nobody reads it.
        const message = String(error.message || '');
        if (/lost frontmost status|-2700/.test(message) && /user input restore/.test(message)) {
            return 'delivered'
        }
        effects.log.error?.(`[Wake Receiver] osascript failed for ${subscriptionId}: ${message}`);
        return {outcome: 'failed', outcomeReason: message}
    }
}

/**
 * @summary Probes the target session's current context occupancy for the receiver's context gate,
 * without disturbing the session.
 *
 * Returns `{contextTokens, lastActivityAt, sessionId}` — the newest assistant turn's
 * `input + cache.read` (the context the next injected turn would re-process) plus the newest
 * activity stamp — or `null` when the adapter has no readable local authority. `null` is the
 * fail-open signal: the gate delivers with a loud warn rather than ever silently withholding a
 * wake. Probe failures are deliberately swallowed into `null`; the receiver's
 * warn line carries the subscription id, and the mailbox stays authoritative throughout.
 *
 * @param {Object} record Durable receiver record (carries its route snapshot).
 * @param {Object} [dependencies] Injectable host effects for tests.
 * @returns {Promise<{contextTokens: Number, lastActivityAt: Number|null, sessionId: String}|null>}
 */
export async function probeSessionContext(record, dependencies = {}) {
    const meta    = record?.route?.harnessTargetMetadata || {};
    const adapter = meta.adapter || null;
    const effects = {
        fetch  : globalThis.fetch,
        fs,
        homedir: os.homedir,
        ...dependencies
    };

    try {
        if (adapter === 'opencode-server') {
            return await probeOpenCodeSession({effects, meta, record});
        }
        if (adapter === 'kimi-server' || adapter === 'kimi-pull-bridge') {
            return await probeKimiWireSession({effects, meta});
        }
    } catch {
        return null;
    }

    return null;
}

/**
 * @summary Reads the OpenCode session's context size through its own loopback server — the same
 * 0600 envelope authority the delivery path uses, so a session rotation automatically re-points
 * the probe at the fresh (cheap) session.
 * @probeDisposition intervention (abort-in-flight)
 * @private
 */
async function probeOpenCodeSession({effects, meta, record}) {
    const envelopePath = meta.envelopePath
        || path.join(effects.homedir(), '.local', 'share', 'opencode', 'wake-envelope.json');
    const envelope = await readOpenCodeEnvelope(effects, envelopePath);

    // The probe READS another session's messages, so a misrouted one leaks a peer's transcript
    // rather than merely misplacing a wake. Same guard, same reason.
    assertOpenCodeEnvelopeOwner(envelope, record);

    const {hostname, port, sessionId, username, password} = envelope;

    const response = await effects.fetch(
        `http://${hostname}:${port}/session/${encodeURIComponent(sessionId)}/message?limit=30`,
        {
            headers: {'authorization': 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')},
            signal : AbortSignal.timeout(4000)
        }
    );
    if (!response.ok) return null;

    const messages = await response.json();
    if (!Array.isArray(messages) || messages.length === 0) return null;

    let contextTokens  = null,
        lastActivityAt = null;

    for (let i = messages.length - 1; i >= 0; i--) {
        const info    = messages[i]?.info || messages[i];
        const created = info?.time?.created;

        if (lastActivityAt === null && Number.isFinite(created)) lastActivityAt = created;

        const tokens = info?.tokens;
        if (info?.role === 'assistant' && tokens && Number.isFinite(tokens.input)) {
            contextTokens = (tokens.input || 0) + (tokens.cache?.read || 0);
            break;
        }
    }

    if (!Number.isFinite(contextTokens)) return null;

    return {contextTokens, lastActivityAt, sessionId};
}

/**
 * @summary Reads the Kimi session's context size from the tail of its `wire.jsonl` usage ledger —
 * the same harness-side telemetry the flatrate forensics were computed from. The session id comes
 * from the seat's wake envelope (rotation-safe); the working-dir bucket is discovered, never
 * assumed.
 * @private
 */
async function probeKimiWireSession({effects, meta}) {
    const envelopePath = meta.envelopePath || path.join(effects.homedir(), '.kimi-code', 'wake-envelope.json');
    const envelope     = await readJson(effects.fs, envelopePath, 'kimi wake envelope');
    const {sessionId}  = envelope;

    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;

    const sessionsRoot = path.join(effects.homedir(), '.kimi-code', 'sessions');

    for (const bucket of await effects.fs.readdir(sessionsRoot)) {
        const wirePath = path.join(sessionsRoot, bucket, sessionId, 'agents', 'main', 'wire.jsonl');

        if (!await effects.fs.pathExists(wirePath)) continue;

        // Tail-read only: these ledgers reach tens of MB inside a single session.
        const {size} = await effects.fs.stat(wirePath);
        const start  = Math.max(0, size - 262_144);
        const handle = await effects.fs.open(wirePath, 'r');
        let   chunk;

        try {
            const buffer = Buffer.alloc(size - start);
            await handle.read(buffer, 0, buffer.length, start);
            chunk = buffer.toString('utf8');
        } finally {
            await handle.close();
        }

        const lines = chunk.split('\n');

        for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i].includes('"usage"')) continue;

            let parsed;
            try { parsed = JSON.parse(lines[i]) } catch { continue; } // a tail-sliced first line is partial

            const usage = parsed?.usage;
            if (!usage || !Number.isFinite(usage.inputOther)) continue;

            let lastActivityAt = parsed.timestamp ?? parsed.time ?? null;
            if (Number.isFinite(lastActivityAt) && lastActivityAt < 1e11) lastActivityAt *= 1000;

            return {
                contextTokens : (usage.inputOther || 0) + (usage.inputCacheRead || 0),
                lastActivityAt: Number.isFinite(lastActivityAt) ? lastActivityAt : null,
                sessionId
            };
        }

        return null; // the located wire ledger has no usable usage line yet
    }

    return null;
}

/**
 * @summary Injection-safe child-process wrapper.
 * @private
 */
function spawnAsync(command, args) {
    return new Promise((resolve, reject) => {
        const child  = spawn(command, args, {stdio: ['ignore', 'ignore', 'pipe']});
        let   stderr = '';
        child.stderr.on('data', value => { stderr += value.toString(); });
        child.on('error', reject);
        child.on('close', code => {
            if (code === 0) return resolve();
            reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
        });
    });
}

/**
 * @summary Reads how long the host's keyboard and pointer have been untouched.
 *
 * `IOHIDSystem`'s `HIDIdleTime` (nanoseconds) is readable without a privacy grant, unlike the
 * keystrokes it gates. Anything unreadable answers `null`, and a rotation then defers.
 *
 * @param {Object} [options]
 * @param {Function} [options.spawnSyncFn=spawnSync] Child-process seam for tests.
 * @param {String} [options.platform=process.platform]
 * @returns {Number|null} Milliseconds since the last human input, or `null` when unreadable.
 */
export function readHumanIdleMs({spawnSyncFn = spawnSync, platform = process.platform} = {}) {
    if (platform !== 'darwin') return null;

    const result = spawnSyncFn('ioreg', ['-r', '-c', 'IOHIDSystem', '-d', '1'], {encoding: 'utf8', timeout: 2000});

    // Only a clean exit is an observation: a failed, killed or timed-out read can still carry numeric
    // output, and a partial idle time must not pass the gate.
    if (!result || result.error || result.signal || result.status !== 0) return null;

    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(result.stdout || '');

    return match ? Math.floor(Number(match[1]) / 1e6) : null
}

/**
 * @summary Reads whether the host's screen is locked.
 *
 * The IORegistry root's `IOConsoleUsers` carry `CGSSessionScreenIsLocked = Yes` only while the screen is
 * locked, readable without a privacy grant. A locked screen keeps the front from every window, and the
 * idle clock reads it as quiet, so a rotation waits for the unlock instead of spending lost activations
 * that cannot succeed. Anything unreadable answers `null`, which leaves the activation's own
 * frontmost check as the guard.
 *
 * @param {Object} [options]
 * @param {Function} [options.spawnSyncFn=spawnSync] Child-process seam for tests.
 * @param {String} [options.platform=process.platform]
 * @returns {Boolean|null} `true` while locked, `false` while unlocked, `null` when unreadable.
 */
export function readScreenLocked({spawnSyncFn = spawnSync, platform = process.platform} = {}) {
    if (platform !== 'darwin') return null;

    const result = spawnSyncFn('ioreg', ['-n', 'Root', '-d', '1'], {encoding: 'utf8', timeout: 2000});

    if (!result || result.error || result.signal || result.status !== 0) return null;

    const stdout = result.stdout || '';

    // The flag's absence proves an unlock only when the read reached the console sessions.
    if (!stdout.includes('"IOConsoleUsers"')) return null;

    return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(stdout)
}

/**
 * @summary Reads one JSON authority file with an adapter-scoped error.
 * @private
 */
async function readJson(fsImpl, filePath, label) {
    try {
        return JSON.parse(await fsImpl.readFile(filePath, 'utf8'));
    } catch (error) {
        throw new Error(`${label} '${filePath}' is unreadable (${error.message})`);
    }
}

/**
 * @summary Returns whether a candidate is a valid TCP port.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function validPort(value) {
    return Number.isInteger(value) && value > 0 && value <= 65535;
}

/**
 * @summary Probes whether a host-local process id still exists.
 * @param {Number} pid
 * @returns {Boolean}
 * @private
 */
function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

/**
 * @summary Escapes a value for interpolation inside an AppleScript string literal.
 * @param {*} value
 * @returns {String}
 * @private
 */
function escapeAppleScript(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * @summary Extends a synthetic hang beyond its configured test attempt bound.
 * @param {Object} adapterConfig
 * @returns {Number}
 * @private
 */
function timeoutForTest(adapterConfig) {
    return Math.max(adapterConfig.attemptTimeoutMs * 2, 50);
}
