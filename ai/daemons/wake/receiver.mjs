/**
 * @module ai/daemons/wake/receiver
 * @summary Explicit-bind signed Shape-B receiver for graphless host wake delivery.
 *
 * The receiver verifies HMAC over the exact request bytes before parsing or persisting them,
 * durably accepts a stable event/source identity before returning 2xx, and drains accepted work
 * through an injected local adapter. It imports no graph, SQLite, Memory Core config, or database
 * path. Container Memory Core owns matching/coalescing/retry; this process owns only the local
 * final mile.
 */
import crypto                from 'node:crypto';
import fs                    from 'node:fs/promises';
import http                  from 'node:http';
import net                   from 'node:net';
import path                  from 'node:path';
import {readFileSync, watch} from 'node:fs';
import {format}              from 'node:util';

import {WakeReceiverState}                       from './receiverState.mjs';
import {createReceiverLiveness}                  from './receiverLiveness.mjs';
import {evaluateContextGate, isIdleOnlyEnvelope} from './contextGatePolicy.mjs';
import {
    dispatchLocalWake,
    findRotationApp,
    probeSessionContext,
    readScreenLocked as readHostScreenLocked
} from './localWakeAdapters.mjs';
import {
    ROTATION_APP_CLOSED,
    ROTATION_APP_RETRY_MS,
    ROTATION_ATTEMPT_TIMED_OUT,
    ROTATION_EXPIRED,
    ROTATION_MAX_AGE_MS,
    ROTATION_RETRY_MS,
    ROTATION_SCREEN_LOCKED,
    ROTATION_TIMEOUT_CONFIRMED_DELIVERED,
    SESSION_ROTATE_EVENT_TYPE,
    WAKE_DIGEST_EVENT_TYPE,
    evaluateGuiRotationDispatch,
    evaluateRotationAttemptTimeout,
    evaluateRotationDeferredOutcome,
    evaluateRotationGuard,
    extractHolderSessionId,
    hasReceiptIdentity,
    isNewSeatSession,
    isRotationExpired,
    isSessionRotation,
    routeAdmits,
    seatHolderKey
} from './sessionRotation.mjs';
import {isEntryModule}                                                        from '../../services/shared/isEntryModule.mjs';
import {
    buildNativePendingTransition,
    hasPrimaryRotationCreatedAttempt,
    hasPrimaryWakeRecipient,
    isBatchCapablePrimaryFamily,
    isValidPrimarySessionRoute,
    MAX_PRIMARY_WAKE_BATCH_EVENTS,
    MAX_URGENT_SPOOL_CANDIDATES,
    SPOOL_CONTENTION_REASONS,
    isUrgentWakeRecord,
    primaryWakeSpoolPath,
    readPrimaryWakeBatchReceipt,
    stagePrimaryWake,
    urgentPrimaryWakeSpoolPath
} from './primaryWakeSpool.mjs';
import {readPrivateWakeJson}                         from './nativeWakeEnrollment.mjs';
import {antigravityOwnerLockOptions, withOutboxLock} from './outboxLock.mjs';
import {readPrimarySessionWake}                      from './primarySessionWake.mjs';
import {
    SOURCE_EVENTS_HANDLED_REASON,
    WAKE_SETTLE_EVENT_TYPE,
    isSettleableSourceEventId,
    isSettleableWakeRecord,
    isUrgentWakeEnvelope
} from '../../services/memory-core/wakeCoalescePolicy.mjs';

export {SOURCE_EVENTS_HANDLED_REASON, WAKE_SETTLE_EVENT_TYPE};

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const CLEAR_HOLD             = Object.freeze({holdStartedAt: null, lastTranscriptGrowthAt: null});

/**
 * @summary Returns whether a value is a non-empty string.
 * @param {*} value
 * @returns {Boolean}
 */
const isNonEmptyString = value => typeof value === 'string' && value.length > 0;

/**
 * @summary Returns whether a value is a strictly positive safe integer.
 * @param {*} value
 * @returns {Boolean}
 */
const isPositiveInt = value => Number.isInteger(value) && value > 0;

/**
 * @summary Returns whether a receiver route targets the native `primary-session` adapter.
 * @param {Object|null|undefined} route
 * @returns {Boolean}
 */
const isPrimarySessionRoute = route => route?.harnessTargetMetadata?.adapter === 'primary-session';

/**
 * @summary Derives a seat's private `primary-sessions/<seat>.json` state file path.
 * @param {String} stateDir
 * @param {String} seat Mailbox identity (`@<name>`).
 * @returns {String}
 */
const primarySessionStatePath = (stateDir, seat) => path.join(stateDir, 'primary-sessions', `${seat.slice(1)}.json`);

/**
 * @summary Projects the signing-key-free public subset of a manifest route for durable records.
 * @param {Object} route
 * @returns {{agentIdentity:String,harnessTargetMetadata:Object,adapterConfig:Object}}
 */
const toPublicRoute = ({agentIdentity, harnessTargetMetadata, adapterConfig}) => ({agentIdentity, harnessTargetMetadata, adapterConfig});

/**
 * @summary Resolves a seat's wake-listener holder state file path when `listenerStateDir` is configured.
 * @param {String|null} listenerStateDir
 * @param {String} identity
 * @returns {String|null}
 */
const seatListenerPath = (listenerStateDir, identity) => listenerStateDir && typeof identity === 'string'
    ? path.join(listenerStateDir, `${identity.replace(/^@/, '')}.json`)
    : null;

/**
 * @summary Starts an unref'd interval timer so background housekeeping never pins process exit.
 * @param {Function} fn
 * @param {Number} ms
 * @returns {NodeJS.Timeout}
 */
function startUnrefInterval(fn, ms) {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
}

/**
 * @summary Collects receiver record keys currently bound in a seat's ordinary or urgent primary-session slots.
 * Returns `null` when the slot file is unreadable so settlement fails closed rather than racing redemption.
 * @param {String} statePath
 * @returns {Promise<Set<String>|null>}
 */
async function readProtectedPrimaryRecordKeys(statePath) {
    let sessionState;

    try {
        sessionState = await readPrimarySessionWake({statePath})
    } catch {
        return null
    }

    const protectedKeys = new Set();

    for (const slot of [sessionState?.inflight, sessionState?.urgentInflight]) {
        if (!slot || typeof slot !== 'object') continue;
        if (isNonEmptyString(slot.recordKey)) protectedKeys.add(slot.recordKey);
        for (const member of Array.isArray(slot.members) ? slot.members : []) {
            if (isNonEmptyString(member?.recordKey)) protectedKeys.add(member.recordKey);
        }
    }

    return protectedKeys
}

/**
 * @summary Normalizes an ISO-8601 timestamp string or finite epoch-ms value to a canonical ISO string.
 * @param {String|Number|null|undefined} value
 * @returns {String|null}
 */
function toCanonicalIsoOrNull(value) {
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return new Date(value).toISOString()
    }
    return null
}

/** @summary Extracts initial priority, urgency, and source-timing metadata from an accepted envelope. */
function deriveAcceptMetadata(envelope, nowMs) {
    const
        urgent       = isUrgentWakeEnvelope(envelope, nowMs),
        sentToMe     = envelope?.payload?.breakdown?.sent_to_me,
        priority     = sentToMe?.highestPriority || sentToMe?.latest?.priority || (urgent ? 'high' : 'normal'),
        sourceSentAt = (urgent
            ? (envelope?.payload?.latestUrgentSentAt || envelope?.payload?.earliestSentAt)
            : (envelope?.payload?.earliestSentAt || envelope?.payload?.latestUrgentSentAt))
            || sentToMe?.latest?.sentAt || null,
        firstQueuedAt = toCanonicalIsoOrNull(envelope?.payload?.firstQueuedAt),
        emittedAt     = typeof envelope?.emittedAt === 'string' ? envelope.emittedAt : null;

    return {
        urgent,
        priority,
        ...(sourceSentAt ? {sourceSentAt} : {}),
        ...(firstQueuedAt ? {firstQueuedAt} : {}),
        ...(emittedAt ? {emittedAt} : {})
    }
}

/**
 * How often a deferred wake is asked again before it fails as `defer-bound-exhausted`. A rotation has
 * bounds of its own (`evaluateRotationDeferredOutcome`).
 * @type {Number}
 */
const DEFER_BOUND = 20;
/**
 * Coalesces the burst of filesystem events one atomic publish produces into a single reload.
 * @type {Number}
 */
const MANIFEST_WATCH_DEBOUNCE_MS = 150;
/**
 * Backstop sweep. `fs.watch` is allowed to miss events — on network and virtualised filesystems it
 * routinely does — so a watcher alone trades a known manual step for an unknown silent one. This is
 * what makes a missed event self-healing rather than permanent: worst case the route goes live one
 * interval late instead of never.
 * @type {Number}
 */
const MANIFEST_RECONCILE_INTERVAL_MS = 30 * 1000;
/**
 * Bounded re-reads when a publish lands mid-read. Boot has no later trigger to fall back on, so an
 * unlucky moment must not be fatal — but a file being rewritten without pause is a real fault and has
 * to surface rather than spin.
 * @type {Number}
 */
const MANIFEST_READ_ATTEMPTS = 3;
const LOOPBACK_HOSTS         = new Set(['127.0.0.1', 'localhost', '::1']);
/**
 * How often the receiver re-drains `pending` records without a new wake arriving. A wake deferred
 * by the context gate flushes when the target session compacts or rotates — both visible
 * only on re-evaluation — so deferrals need their own clock; a flush that waited for the next wake
 * could wait forever on a quiet seat. Sized well under any provider cache warm window so a
 * legitimately-flushed deferral still lands warm.
 * @type {Number}
 */
const DRAIN_RETRY_INTERVAL_MS = 60 * 1000;
/**
 * How often terminal records past `RECORD_RETENTION_MS` retire (`WakeReceiverState#pruneRecords`).
 * About 216 records a day arrive, so a pass moves a handful.
 * @type {Number}
 */
const RECORD_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const PRODUCTION_ADAPTERS      = new Set([
    'osascript',
    'tmux',
    'claude-courier',
    'codex-app-server',
    'opencode-server',
    'kimi-server',
    'kimi-pull-bridge',
    'primary-session',
    'acp-session'
]);
/**
 * How long one receiver step may stay unsettled before the process counts as stuck. A promise that
 * never settles throws nothing, so its age is the only signal it leaves. A step of many reads reports
 * each of them and is measured from the last, so a slow host doesn't count as stuck. A dispatch is
 * bounded by its route's own `attemptTimeoutMs`, which the adapter already races, so `dispatch` here is
 * only the settlement headroom on top of it.
 * @type {Object<String, Number>}
 */
const STEP_BOUNDS_MS            = {accept: 15 * 1000, reload: 15 * 1000, drain: 60 * 1000, dispatch: 30 * 1000, prune: 60 * 1000};
const STEP_WATCHDOG_INTERVAL_MS = 5 * 1000;

/**
 * @summary Loads a 0600 route manifest without leaking signing keys into logs or state records.
 *
 * Retired `osascript` wake routes and legacy adapterless routes are omitted with a warning naming
 * the subscription and reason so one stale route on an upgraded host never prevents the receiver
 * from serving healthy peers; malformed native, rotation, or active routes still fail closed.
 *
 * @param {String} manifestPath Absolute JSON manifest path.
 * @param {Object} [options={}]
 * @param {Object} [options.fsModule=fs] Filesystem adapter (`stat`, `readFile`).
 * @param {Object} [options.logger=console] Logger for skipped-route warnings.
 * @returns {Promise<Object>}
 */
export async function loadWakeReceiverManifest(manifestPath, {fsModule = fs, logger = console} = {}) {
    if (!path.isAbsolute(manifestPath || '')) {
        throw new Error('Wake receiver requires an absolute manifest path');
    }

    const stat = await fsModule.stat(manifestPath);
    if ((stat.mode & 0o077) !== 0) {
        throw new Error(`Wake receiver manifest '${manifestPath}' must be mode 0600`);
    }

    const manifest = JSON.parse(await fsModule.readFile(manifestPath, 'utf8'));
    if (manifest?.schemaVersion !== 1 || !manifest.routes || typeof manifest.routes !== 'object') {
        throw new Error('Wake receiver manifest requires schemaVersion=1 and a routes object');
    }

    const assertRoute = (subscriptionId, guards) => {
        for (const [invalid, detail] of guards) {
            if (invalid) throw new Error(`Wake receiver route '${subscriptionId}' ${detail}`);
        }
    };

    for (const [subscriptionId, route] of Object.entries(manifest.routes)) {
        const skipRoute = (label, reason) => {
            delete manifest.routes[subscriptionId];
            logger?.warn?.(`[Wake Receiver] ${label} '${subscriptionId}' (${route.agentIdentity}): ${reason}`);
        };

        assertRoute(subscriptionId, [
            [!subscriptionId.startsWith('WAKE_SUB:'), 'requires a WAKE_SUB subscription id'],
            [typeof route?.signingKey !== 'string' || route.signingKey.length < 32, 'requires a signingKey'],
            [!isNonEmptyString(route?.agentIdentity), 'requires an agentIdentity'],
            [!route?.harnessTargetMetadata || typeof route.harnessTargetMetadata !== 'object', 'requires harnessTargetMetadata']
        ]);

        const metadata = route.harnessTargetMetadata;
        const adapter  = metadata.adapter;

        if (!isNonEmptyString(adapter)) {
            skipRoute('skipping route', 'harnessTargetMetadata.adapter is missing');
            continue;
        }

        assertRoute(subscriptionId, [
            [!PRODUCTION_ADAPTERS.has(adapter), `has unsupported production adapter '${adapter}'`],
            [route.admits !== undefined && ![WAKE_DIGEST_EVENT_TYPE, SESSION_ROTATE_EVENT_TYPE].includes(route.admits), `admits unsupported envelope type '${route.admits}'`]
        ]);

        const admits = routeAdmits(route);
        if (adapter === 'osascript' && admits !== SESSION_ROTATE_EVENT_TYPE && metadata.appName !== 'OpenCode') {
            skipRoute('skipping retired route', `cannot use osascript for ${admits} on app '${metadata.appName}'`);
            continue;
        }

        const timeoutMs    = route.adapterConfig?.attemptTimeoutMs;
        const gate         = route.adapterConfig?.contextGate;
        const isWebhook    = metadata.addressType === 'webhookUrl';
        const tmuxName     = metadata.addressType === 'tmuxSession' ? metadata.instanceAddress : metadata.tmuxSession;
        const webhook      = isWebhook ? URL.parse(metadata.instanceAddress) : null;
        const acpConfig    = route.adapterConfig?.acpSession || {};
        const acpHostUrl   = acpConfig.hostUrl ?? metadata.hostUrl;
        const acpParsedUrl = adapter === 'acp-session' && isNonEmptyString(acpHostUrl) ? URL.parse(acpHostUrl) : null;
        const acpSeatId    = acpConfig.seatId ?? metadata.seatId;
        const acpSessionId = acpConfig.sessionId !== undefined ? acpConfig.sessionId : metadata.sessionId;
        // A rotation opens a fresh session for one seat: either on an instance-addressed Claude osascript
        // route or on a host-admitted Antigravity primary-session route validated above.
        const validRotateRoute = adapter === 'primary-session' ||
            (adapter === 'osascript' && ['userDataDir', 'pid'].includes(metadata.addressType) && isNonEmptyString(metadata.instanceAddress));

        assertRoute(subscriptionId, [
            [adapter === 'osascript' && admits === SESSION_ROTATE_EVENT_TYPE && metadata.appName !== 'Claude',
                `cannot use osascript for ${admits} on app '${metadata.appName}'`],
            [!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000, 'requires positive adapterConfig.attemptTimeoutMs'],
            [gate !== undefined && (!isPositiveInt(gate?.maxContextTokens) || !isPositiveInt(gate?.warnContextTokens) || gate.warnContextTokens > gate.maxContextTokens),
                'has an invalid adapterConfig.contextGate (requires positive integers with warnContextTokens <= maxContextTokens)'],
            [gate?.activeWithinMs !== undefined && !isPositiveInt(gate.activeWithinMs),
                'has an invalid adapterConfig.contextGate.activeWithinMs (requires a positive integer when present)'],
            [adapter === 'codex-app-server' && (metadata.appName !== 'Codex' || !isNonEmptyString(route.adapterConfig?.codexBinary)),
                'requires Codex app metadata and adapterConfig.codexBinary'],
            [adapter === 'primary-session' && !isValidPrimarySessionRoute(route, metadata), 'has invalid primary-session admission'],
            [adapter === 'acp-session' && !isNonEmptyString(acpSeatId), 'acp-session requires a non-empty seatId'],
            [adapter === 'acp-session' && (!acpParsedUrl || acpParsedUrl.protocol !== 'http:' || !LOOPBACK_HOSTS.has(acpParsedUrl.hostname)),
                'acp-session requires a loopback http hostUrl'],
            [adapter === 'acp-session' && acpSessionId !== undefined && acpSessionId !== null && !isNonEmptyString(acpSessionId),
                'acp-session sessionId must be a non-empty string when provided'],
            [adapter === 'tmux' && !isWebhook && !isNonEmptyString(tmuxName), 'requires an explicit tmux session'],
            [isWebhook && !webhook, 'requires a valid webhookUrl instanceAddress'],
            [isWebhook && webhook && !LOOPBACK_HOSTS.has(webhook.hostname), 'webhookUrl must stay loopback-only'],
            [route.admits === SESSION_ROTATE_EVENT_TYPE && !validRotateRoute,
                `admits ${SESSION_ROTATE_EVENT_TYPE} only on an instance-addressed osascript or antigravity primary-session route`]
        ]);
    }

    return manifest;
}

/**
 * @summary Computes the hexadecimal HMAC-SHA256 Shape-B signature over exact raw body bytes.
 * @param {Buffer|String} rawBody
 * @param {String}        signingKey
 * @returns {String}
 */
export function signWakePayload(rawBody, signingKey) {
    if ((!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') || typeof signingKey !== 'string' || signingKey.length === 0) {
        throw new Error('signWakePayload requires a body and non-empty signingKey');
    }

    return crypto.createHmac('sha256', signingKey).update(rawBody).digest('hex');
}

/**
 * @summary Compares an exact-body HMAC against the hexadecimal Shape-B signature header.
 * @param {Buffer} rawBody
 * @param {String} signingKey
 * @param {String} signature
 * @returns {Boolean}
 */
export function verifyWakeSignature(rawBody, signingKey, signature) {
    if (!Buffer.isBuffer(rawBody) || typeof signingKey !== 'string' || !/^[a-f0-9]{64}$/i.test(signature || '')) {
        return false;
    }

    const expected = crypto.createHmac('sha256', signingKey).update(rawBody).digest();
    const received = Buffer.from(signature, 'hex');

    return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

/**
 * @summary Creates an HTTP receiver plus its serial durable drain.
 *
 * @param {Object} options
 * @param {Object} options.manifest Loaded route manifest.
 * @param {WakeReceiverState} options.state
 * @param {Function} [options.dispatch=dispatchLocalWake] Local adapter `(record) => outcome`.
 * @param {Function} [options.contextProbe=probeSessionContext] Session context probe
 *   `(record) => {contextTokens, lastActivityAt, sessionId}|null` for the delivery-time context gate.
 * @param {Object} [options.logger=console]
 * @param {Number} [options.maxBodyBytes=DEFAULT_MAX_BODY_BYTES]
 * @param {Function} [options.onAccepted] Called after each accept that completes, so the receiver's liveness can stamp it.
 * @param {Function} [options.onStuck] `({step, subscriptionId, ageMs}) => void`, called once when a step outlives its bound;
 *   `subscriptionId` names the route a stuck dispatch serves.
 * @param {Object} [options.stepBoundsMs=STEP_BOUNDS_MS] Bound per step: `accept`, `reload`, `drain`, and `dispatch` as
 *   headroom over the route's `attemptTimeoutMs`.
 * @param {Number} [options.watchdogIntervalMs=STEP_WATCHDOG_INTERVAL_MS]
 * @param {Number} [options.rotationRetryMs=ROTATION_RETRY_MS] How soon a deferred rotation is asked again.
 * @param {Function} [options.clock=Date.now] The clock a rotation's deadline is read against.
 * @param {Function} [options.readScreenLocked] `() => Boolean|null`, the host's lock state; a locked screen
 *   parks a rotation without an activation (`sessionRotation.mjs`).
 * @param {Function} [options.findSeatApp=findRotationApp] `(record) => Promise<Number|null>`, the app a rotation types
 *   into; `null` parks the rotation like a locked screen.
 * @param {Number} [options.appRetryMs=ROTATION_APP_RETRY_MS] How soon a rotation that waits for its app is looked up again.
 * @param {Function} [options.readSpoolPointer] Async JSON reader for the primary spool pointer (`readPrivateWakeJson`).
 * @param {String|null} [options.listenerStateDir] Where the Claude wake listener records each seat's holder
 *   (`<identity>.json`); defaults to `listeners` beside the manifest, the layout `wakeListenerHook.mjs` writes.
 * @returns {{server:http.Server,drain:Function,setManifest:Function,track:Function}}
 */
export function createWakeReceiver({
    manifest,
    state,
    dispatch           = dispatchLocalWake,
    dispatchPrimary    = stagePrimaryWake,
    readSpoolPointer   = readPrivateWakeJson,
    manifestPath       = null,
    contextProbe       = probeSessionContext,
    logger             = console,
    maxBodyBytes       = DEFAULT_MAX_BODY_BYTES,
    onAccepted         = null,
    onStuck            = null,
    stepBoundsMs       = STEP_BOUNDS_MS,
    watchdogIntervalMs = STEP_WATCHDOG_INTERVAL_MS,
    rotationRetryMs    = ROTATION_RETRY_MS,
    clock              = Date.now,
    readScreenLocked   = readHostScreenLocked,
    findSeatApp        = findRotationApp,
    appRetryMs         = ROTATION_APP_RETRY_MS,
    listenerStateDir   = manifestPath ? path.join(path.dirname(manifestPath), 'listeners') : null
} = {}) {
    if (!manifest?.routes || !(state instanceof WakeReceiverState)) {
        throw new Error('createWakeReceiver requires a loaded manifest and WakeReceiverState');
    }

    // The route table is read per request rather than captured once, so a seat that publishes a route
    // while this process is running becomes deliverable without a restart. Previously the manifest was
    // a boot-time snapshot: a route added afterwards answered 404, and a 404 is a 4xx that the sender
    // degrades immediately with no retry — so a correctly-published route went permanently deaf on its
    // first wake, and the only remedy was the restart an incident is most likely to forbid.
    let activeManifest = manifest;
    let stateMutex     = Promise.resolve();
    let runningDrain   = null;
    let queuedDrain    = null;
    let rotationRetry  = null;
    let rotationDueAt  = 0;

    const withStateMutex = task => {
        const next = stateMutex.then(task, task);
        stateMutex = next.catch(() => {});
        return next
    };

    const inFlight      = new Set(),
          lateRotations = new Map();

    // A deferred rotation is asked again within about a second rather than at the next periodic
    // re-drain, so the pause it waits for is the first one, not the first one a minute later. One timer
    // serves them all, and the earliest wish wins.
    const scheduleRotationRetry = (delayMs = rotationRetryMs) => {
        const at = Date.now() + delayMs;

        if (rotationRetry && rotationDueAt <= at) return;
        clearTimeout(rotationRetry);
        rotationDueAt = at;
        rotationRetry = setTimeout(() => { rotationRetry = null; void drain() }, delayMs);
        rotationRetry.unref?.()
    };

    // The session that holds a Claude seat ({@link seatHolderKey}), read synchronously so the adapter can
    // ask again right before its fresh-session keystroke; `null` when the record is missing or unreadable.
    const readSeatHolder = identity => {
        const filePath = seatListenerPath(listenerStateDir, identity);
        if (!filePath) return null;

        try {
            return seatHolderKey(JSON.parse(readFileSync(filePath, 'utf8')))
        } catch {
            return null
        }
    };

    /**
     * @summary Holds a step under the watchdog until it settles.
     * @param {String} step A {@link STEP_BOUNDS_MS} key.
     * @param {Promise|Function} work The promise, or `moved => promise`, which calls `moved()` whenever it got further.
     * @param {Number} [boundMs=stepBoundsMs[step]]
     * @param {String} [subscriptionId] The route a dispatch serves, named if it sticks.
     * @returns {Promise} The same outcome.
     */
    const track = (step, work, boundMs = stepBoundsMs[step], subscriptionId) => {
        const entry = {step, boundMs, subscriptionId, movedAt: Date.now()};

        inFlight.add(entry);

        return Promise.resolve(typeof work === 'function' ? work(() => { entry.movedAt = Date.now() }) : work).finally(() => inFlight.delete(entry))
    };

    // Reports the first step that outlives its bound, once. A stuck step leaves nothing to catch, and
    // its owner is the supervisor: the production `onStuck` exits so the LaunchAgent restarts a fresh process.
    const watchdog = startUnrefInterval(() => {
        const now = Date.now();

        for (const {step, boundMs, subscriptionId, movedAt} of inFlight) {
            if (now - movedAt > boundMs) {
                clearInterval(watchdog);
                logger.error?.(`[Wake Receiver] STUCK: ${step}${subscriptionId ? ` for ${subscriptionId}` : ''} unsettled for ${now - movedAt} ms (bound ${boundMs} ms)`);
                onStuck?.({step, subscriptionId, ageMs: now - movedAt});
                return
            }
        }
    }, watchdogIntervalMs);

    // Every state call below runs under the watchdog.
    const watched = {
        accept    : options   => track('accept', state.accept(options)).then(accepted => (onAccepted?.(), accepted)),
        list      : filter    => track('drain', moved => state.list(filter, {moved})),
        transition: (...args) => track('drain', state.transition(...args))
    };

    const nowIso     = () => new Date(clock()).toISOString();
    const trackDrain = (work, fallback = null) => track('drain', work).catch(() => fallback);

    /**
     * @summary Transitions a record into a finished outcome while clearing active hold markers.
     * @param {String} recordKey
     * @param {String} from
     * @param {String} to
     * @param {Object} [patch={}]
     * @param {String} [finishedAt=nowIso()]
     * @returns {Promise<Object|null>}
     */
    const finishRecord = (recordKey, from, to, patch = {}, finishedAt = nowIso()) =>
        watched.transition(recordKey, from, to, {...CLEAR_HOLD, ...patch, dispatchFinishedAt: finishedAt});

    /**
     * @summary Returns a record to `pending` with a named deferral reason and cleared hold markers.
     * @param {String} recordKey
     * @param {String} from
     * @param {String} deferReason
     * @param {Object} [extra={}]
     * @returns {Promise<Object|null>}
     */
    const parkPending = (recordKey, from, deferReason, extra = {}) =>
        watched.transition(recordKey, from, 'pending', {...CLEAR_HOLD, deferReason, ...extra});

    /**
     * @summary Builds the delivery metadata patch shared by receipt projection and direct dispatch delivery.
     * @param {Object} record
     * @param {String} finishedAt
     * @param {Boolean} isNative
     * @param {Object|null} [source=null]
     * @returns {Object}
     */
    const buildDeliveredPatch = (record, finishedAt, isNative, source = null) => ({
        waitStage          : 'delivered',
        recipientObservedAt: source?.recipientObservedAt || finishedAt,
        ...(source?.acknowledged === false ? {acknowledged: false} : {}),
        ...(source?.bindingState ? {bindingState: source.bindingState} : {}),
        ...(isNative ? {hostStagedAt: record.hostStagedAt || finishedAt, namedDependency: null, blockedByWake: null} : {})
    });

    /**
     * @summary Fails an expired rotation unless durable creation evidence proves it already opened.
     * @param {Object} rec
     * @param {String} fromState
     * @param {Boolean} [logExpiry=false]
     * @returns {Promise<Boolean>}
     */
    const failIfNativeRotationExpired = async (rec, fromState, logExpiry = false) => {
        if (!isRotationExpired(rec, clock()) || await trackDrain(hasPrimaryRotationCreatedAttempt(rec, state.stateDir), false)) {
            return false;
        }

        await watched.transition(rec.recordKey, fromState, 'failed', {outcomeReason: ROTATION_EXPIRED, dispatchFinishedAt: nowIso()});
        if (logExpiry) {
            logger.error?.(
                `[Wake Receiver] rotation EXPIRED ${rec.subscriptionId}: not opened by its hold's end, or ` +
                `${ROTATION_MAX_AGE_MS} ms after its accept without a hold`
            );
        }
        return true;
    };

    /**
     * @summary Returns the retry delay when a GUI rotation remains parked, or `null` when ready to dispatch.
     * @param {Object} record
     * @param {Object|undefined} lateEntry
     * @returns {Promise<Number|null>}
     */
    const getParkedRotationRetryMs = async (record, lateEntry) => {
        if (isRotationExpired(record, clock())) return null;
        if (lateEntry?.pending && !isNewSeatSession(record.seatHolder, readSeatHolder(record.envelope.agentIdentity))) return appRetryMs;
        if (record.attemptTimeoutCount > 0 && readSeatHolder(record.envelope.agentIdentity) !== record.seatHolder) return null;
        if (record.deferReason === ROTATION_SCREEN_LOCKED && readScreenLocked() === true) return rotationRetryMs;
        if (record.deferReason === ROTATION_APP_CLOSED && await trackDrain(findSeatApp(record), false) === null) return appRetryMs;
        return null;
    };

    /**
     * @summary Swaps in an already-validated manifest. Callers load and validate first, so a manifest
     * this process would reject can never displace a working route table — a stale receiver must not
     * be convertible into a dead one.
     * @param {Object} next A manifest returned by {@link loadWakeReceiverManifest}.
     * @returns {Number} Route count now serving.
     */
    const setManifest = next => {
        if (!next?.routes || typeof next.routes !== 'object') {
            throw new Error('createWakeReceiver.setManifest requires a loaded manifest');
        }

        activeManifest = next;

        return Object.keys(next.routes).length
    };

    const runDrainPass = async () => {
            const rawList          = await watched.list('pending'),
                  isSpoolContended = item => SPOOL_CONTENTION_REASONS.includes(item.deferReason),
                  pending          = [
                      ...rawList.filter(item => isUrgentWakeRecord(item)),
                      ...rawList.filter(item => !isUrgentWakeRecord(item))
                  ];

            const batchReceipts                   = new Map(),
                  urgentBlockerBySeat             = new Map(),
                  normalBlockerBySeat             = new Map(),
                  stagedCandidatesBySeat          = new Map(),
                  sessionStateBySeat              = new Map(),
                  shouldReevaluateContendedWaiter = async (seat, currentRoute, record, isOrdinary) => {
                      if (!isBatchCapablePrimaryFamily(currentRoute.adapterConfig?.primarySession?.family)) {
                          return false;
                      }
                      const cacheKey = `${seat}:${isOrdinary ? 'normal' : 'urgent'}`;
                      if (!stagedCandidatesBySeat.has(cacheKey)) {
                          const spoolPath = (isOrdinary ? primaryWakeSpoolPath : urgentPrimaryWakeSpoolPath)(state.stateDir, seat);
                          const pointer   = await trackDrain(readSpoolPointer(spoolPath));
                          stagedCandidatesBySeat.set(cacheKey, {
                              pointer,
                              candidates: new Set(Array.isArray(pointer?.candidates) ? pointer.candidates : [])
                          });
                      }
                      const {pointer, candidates} = stagedCandidatesBySeat.get(cacheKey);
                      if (candidates.has(record.recordKey)) {
                          return Boolean(currentRoute.adapterConfig?.contextGate);
                      }
                      const cap = isOrdinary ? MAX_PRIMARY_WAKE_BATCH_EVENTS - 1 : MAX_URGENT_SPOOL_CANDIDATES;
                      if (!pointer || pointer.recordKey !== record.blockedByWake || candidates.size >= cap ||
                          record.expectedRecipient || record.nativeInitiatedAt) {
                          return false;
                      }
                      if (!sessionStateBySeat.has(seat)) {
                          const statePath = primarySessionStatePath(state.stateDir, seat);
                          sessionStateBySeat.set(seat, await trackDrain(readPrimarySessionWake({statePath})));
                      }
                      const sessionState  = sessionStateBySeat.get(seat),
                            activeAttempt = isOrdinary ? sessionState?.inflight : sessionState?.urgentInflight;
                      if (activeAttempt?.recordKey === pointer.recordKey) {
                          return false;
                      }
                      candidates.add(record.recordKey);
                      return true;
                  };

            // Receipt projection is not a new send. Finish every already-observed batch member first so
            // non-prefix overflow batches release their spool slot before remaining records stage.
            const remaining = [];
            for (const record of pending) {
                const receipt = isPrimarySessionRoute(record.route) &&
                    await trackDrain(readPrimaryWakeBatchReceipt(record, state.stateDir, batchReceipts));
                if (receipt) {
                    const finishedAt = nowIso();
                    await finishRecord(record.recordKey, 'pending', 'delivered', {
                        expectedRecipient: receipt.recipient,
                        ...buildDeliveredPatch(record, finishedAt, true, receipt)
                    }, finishedAt);
                } else {
                    remaining.push(record);
                }
            }

            const isRetiredGuiWake = (meta, isRot) => {
                if (isRot || !meta) return false;
                if (meta.addressType === 'webhookUrl') return false;
                if (!meta.adapter) return true;
                return meta.adapter === 'osascript' && meta.appName !== 'OpenCode';
            };

            for (const record of remaining) {
                // Only a presently admitted route may send a native wake. A historical legacy GUI wake
                // snapshot upgrades onto its seat's live native route, and never types or downgrades.
                const current    = activeManifest.routes[record.subscriptionId],
                      oldMeta    = record.route?.harnessTargetMetadata,
                      curMeta    = current?.harnessTargetMetadata,
                      oldNative  = isPrimarySessionRoute(record.route),
                      newNative  = isPrimarySessionRoute(current),
                      isRot      = isSessionRotation(record.envelope),
                      retiredGui = isRetiredGuiWake(oldMeta, isRot) || isRetiredGuiWake(curMeta, isRot);
                if (oldNative || newNative || retiredGui) {
                    if (!current || current.agentIdentity !== record.route?.agentIdentity ||
                        current.agentIdentity !== record.envelope?.agentIdentity ||
                        record.envelope?.subscriptionId !== record.subscriptionId ||
                        record.envelope?.eventType !== routeAdmits(current) || !newNative) {
                        if (isRot && await failIfNativeRotationExpired(record, 'pending')) continue;
                        if (!oldNative && retiredGui && (oldMeta?.appName === 'Claude' || curMeta?.appName === 'Claude')) {
                            await finishRecord(record.recordKey, 'pending', 'skipped', {outcomeReason: 'osascript-wake-retired:Claude'});
                            continue;
                        }
                        await parkPending(record.recordKey, 'pending', 'primary-session-route-unavailable');
                        continue;
                    }
                }
                if (newNative && !isRot && isSpoolContended(record)) {
                    const seat       = current.agentIdentity,
                          isOrdinary = record.deferReason === 'earlier native wake outstanding',
                          isUrgent   = record.deferReason === 'earlier urgent native wake outstanding',
                          blockerKey = (isOrdinary ? normalBlockerBySeat : urgentBlockerBySeat).get(seat);

                    if (blockerKey && record.blockedByWake === blockerKey &&
                        !((isOrdinary || isUrgent) && await shouldReevaluateContendedWaiter(seat, current, record, isOrdinary))) {
                        continue;
                    }
                }
                // A GUI rotation waiting on an unsettled timed-out attempt, a locked screen, or a closed app stays
                // parked while that holds; a native primary-session rotation uses loopback RPC and needs none of them.
                const osascriptRotation = isRot && !newNative,
                      lateEntry         = osascriptRotation ? lateRotations.get(record.recordKey) : undefined,
                      parkedRetryMs     = osascriptRotation ? await getParkedRotationRetryMs(record, lateEntry) : null;
                if (parkedRetryMs !== null) {
                    scheduleRotationRetry(parkedRetryMs);
                    continue;
                }

                const dispatching = await watched.transition(record.recordKey, 'pending', 'dispatching', {
                    dispatchStartedAt: new Date().toISOString(),
                    ...(newNative ? {route: toPublicRoute(current)} : {})
                });
                if (!dispatching) continue;

                // Native rotations past their deadline never open unless durable creation evidence exists.
                if (isRot && newNative && await failIfNativeRotationExpired(dispatching, 'dispatching', true)) continue;

                let rotationGuard, rotationHolder;

                if (osascriptRotation) {
                    const identity = dispatching.envelope.agentIdentity,
                          pre      = evaluateGuiRotationDispatch({
                              record      : dispatching,
                              holder      : readSeatHolder(identity),
                              now         : clock(),
                              screenLocked: readScreenLocked(),
                              latePending : Boolean(lateEntry?.pending),
                              lateOutcome : lateEntry?.pending === false ? lateEntry.result : null
                          });

                    if (lateEntry && (!lateEntry.pending || pre.action !== 'defer')) lateRotations.delete(record.recordKey);
                    if (pre.action !== 'dispatch') {
                        await watched.transition(record.recordKey, 'dispatching', pre.state, pre.patch);
                        if (pre.logLevel) logger[pre.logLevel]?.(pre.log);
                        if (pre.action === 'defer') scheduleRotationRetry(pre.retryKind === 'app' ? appRetryMs : rotationRetryMs);
                        continue;
                    }

                    const holderPath = seatListenerPath(listenerStateDir, identity);
                    dispatching.seatHolder = pre.seatHolder;
                    rotationGuard          = () => evaluateRotationGuard({baseline: pre.seatHolder, holder: readSeatHolder(identity), postTimeout: pre.postTimeout});
                    rotationHolder         = holderPath
                        ? {path: holderPath, sessionId: extractHolderSessionId(pre.seatHolder)}
                        : null;
                }

                // The context gate: after the non-idempotency marker, before the adapter runs.
                // A defer returns the record to `pending` — the wake waits for the target session
                // to compact or rotate; the mailbox stays the authority, so nothing is ever lost.
                // A rotation is exempt: it exists because the session is full, so a size read
                // could only hold it back from the one act that empties it.
                const gateConfig        = dispatching.route?.adapterConfig?.contextGate;
                let   contextGateWarned = Boolean(dispatching.contextGateWarned);

                if (gateConfig && contextProbe && !isSessionRotation(dispatching.envelope)) {
                    const probe = await trackDrain(contextProbe(dispatching));
                    const gate  = evaluateContextGate({
                        probe,
                        maxContextTokens : gateConfig.maxContextTokens,
                        warnContextTokens: gateConfig.warnContextTokens,
                        activeWithinMs   : gateConfig.activeWithinMs,
                        idleOnly         : isIdleOnlyEnvelope(dispatching.envelope)
                    });
                    const gateProbePatch = {lastGateOutcome: gate.gateOutcome, probedContextTokens: gate.contextTokens};

                    // The active-session skip: an idle-only wake exists to end an idle stretch, and a
                    // probe that shows the session working says there is none to end. Terminal, not
                    // deferred — a nudge parked until the seat goes quiet would land on a seat that
                    // already moved; the detector raises a fresh one when the next stretch comes. A
                    // wake carrying any content (a message, a GitHub notification pulse) never skips.
                    if (gate.action === 'skip') {
                        await finishRecord(record.recordKey, 'dispatching', 'skipped', {
                            outcomeReason: `context-gate:${gate.gateOutcome}`,
                            ...gateProbePatch
                        }, new Date().toISOString());
                        logger.log?.(
                            `[Wake Receiver] context gate SKIPPED ${record.subscriptionId}: idle-only wake, ` +
                            `session active ${gate.activeAgoMs} ms ago (within ${gateConfig.activeWithinMs} ms); no idle stretch to end`
                        );
                        continue;
                    }

                    if (gate.action === 'defer') {
                        const deferCount = (dispatching.deferCount || 0) + 1;

                        await parkPending(record.recordKey, 'dispatching', `context-gate:${gate.contextTokens}>${gateConfig.maxContextTokens}`, {
                            deferCount,
                            deferredAt: new Date().toISOString(),
                            ...gateProbePatch
                        });
                        logger.warn?.(
                            `[Wake Receiver] context gate DEFERRED ${record.subscriptionId}: session at ` +
                            `${gate.contextTokens} tokens (> ${gateConfig.maxContextTokens}); the wake waits for ` +
                            `compaction or session rotation, mailbox stays authoritative (defer #${deferCount})`
                        );
                        continue;
                    }

                    // The session-cost digest line (AC-2): a wake delivered through a
                    // gated route whose probe succeeded carries the session's context position
                    // in the injected digest. The envelope COPY keeps the durable record
                    // byte-identical to the signed, accepted payload; absent probe data (the
                    // fail-open 'unknown' arm) adds no field — no line, no noise.
                    if (gate.gateOutcome === 'within' || gate.gateOutcome === 'warn') {
                        const sessionContext = {contextTokens: gate.contextTokens, maxContextTokens: gateConfig.maxContextTokens};
                        dispatching.envelope = {...dispatching.envelope, payload: {...dispatching.envelope?.payload, sessionContext}};
                    }

                    if (gate.gateOutcome === 'unknown' && !contextGateWarned) {
                        logger.warn?.(`[Wake Receiver] context gate could not probe ${record.subscriptionId}; delivering fail-open (never silently withheld)`);
                        contextGateWarned = true;
                    } else if (gate.gateOutcome === 'warn') {
                        logger.warn?.(
                            `[Wake Receiver] context gate warns ${record.subscriptionId}: session at ` +
                            `${gate.contextTokens} tokens, defers above ${gateConfig.maxContextTokens}; delivering`
                        );
                    }
                }

                const pendingGatePatch = contextGateWarned ? {contextGateWarned: true} : {};
                let   outcome          = 'failed',
                      outcomeReason,
                      expectedRecipient,
                      nativeReceipt    = null;

                // A manifest can change while context probing awaited. Do not let a captured GUI
                // snapshot type after that route has been cut over to native delivery.
                if (activeManifest.routes[record.subscriptionId] !== current) {
                    await parkPending(record.recordKey, 'dispatching', 'route-changed-before-dispatch', pendingGatePatch);
                    continue;
                }

                try {
                    // An adapter returns either a bare outcome string or `{outcome, outcomeReason}`.
                    // The reason channel lets a terminal failure name its cause without throwing —
                    // throwing would change the retry semantics, and the cause belongs on the record
                    // regardless of how the adapter chose to end.
                    const native         = isPrimarySessionRoute(dispatching.route),
                          nativeRotation = native && isSessionRotation(dispatching.envelope),
                          isAcpRoute     = dispatching.route?.harnessTargetMetadata?.adapter === 'acp-session';
                    // the adapters write their lines through the receiver's logger, so each one carries its time
                    const result = await track('dispatch', native ? dispatchPrimary(dispatching, {state, stateDir: state.stateDir, manifestPath, now: clock}) : dispatch(dispatching, {
                        log     : logger,
                        stateDir: state.stateDir,
                        ...(isAcpRoute && current?.signingKey ? {signPayload: rawBody => signWakePayload(rawBody, current.signingKey)} : {}),
                        ...(rotationGuard ? {rotationGuard, rotationHolder} : {})
                    }),
                        (dispatching.route?.adapterConfig?.attemptTimeoutMs || 0) + stepBoundsMs.dispatch, record.subscriptionId);

                    outcome = typeof result === 'string' ? result : native ? result?.status : result?.outcome;

                    if (native && result?.recipient && typeof result.recipient === 'object') {
                        expectedRecipient = Object.fromEntries(['seat', 'generation', 'threadId', 'recordKey', 'nonce']
                            .filter(key => typeof result.recipient[key] === 'string')
                            .map(key => [key, result.recipient[key]]));
                    }

                    const nativeRotationTerminal = nativeRotation && (outcome === 'failed' || (outcome === 'unknown' && result?.terminal === true));

                    if (native && !nativeRotationTerminal && ['pending', 'unknown'].includes(outcome)) {
                        const attemptIso   = nowIso(),
                              deferReason  = String(result?.reason || 'primary-session-unresolved'),
                              spoolBlocked = SPOOL_CONTENTION_REASONS.includes(deferReason),
                              seat         = dispatching.route.agentIdentity;

                        if (!spoolBlocked && !nativeRotation) {
                            const blockers = isUrgentWakeRecord(dispatching) ? urgentBlockerBySeat : normalBlockerBySeat;
                            if (!blockers.has(seat)) blockers.set(seat, record.recordKey);
                        }

                        const blockedByWake = spoolBlocked && !nativeRotation
                            ? (deferReason === 'earlier native wake outstanding' ? normalBlockerBySeat : urgentBlockerBySeat).get(seat) || null
                            : null;
                        const {patch, unresponsiveWarning} = buildNativePendingTransition({
                            record: dispatching, result, outcome, attemptIso, blockedByWake, expectedRecipient, pendingGatePatch
                        });
                        await watched.transition(record.recordKey, 'dispatching', 'pending', patch);
                        if (unresponsiveWarning) logger.warn?.(unresponsiveWarning);
                        if (nativeRotation) scheduleRotationRetry();
                        continue;
                    }

                    if (native && !nativeRotationTerminal && (outcome !== 'delivered' || !hasPrimaryWakeRecipient(result?.recipient, {seat: dispatching.route.agentIdentity, recordKey: dispatching.recordKey}))) {
                        await parkPending(record.recordKey, 'dispatching', 'primary-session-invalid-outcome', pendingGatePatch);
                        if (nativeRotation) scheduleRotationRetry();
                        continue;
                    }
                    if (native) {
                        nativeReceipt = {
                            recipientObservedAt: typeof result?.recipientObservedAt === 'string' ? result.recipientObservedAt : null,
                            acknowledged       : result?.acknowledged,
                            bindingState       : nativeRotation && ['bound', 'deferred'].includes(result?.bindingState) ? result.bindingState : null
                        };
                    }
                    if (result?.outcomeReason) outcomeReason = String(result.outcomeReason);

                    if (!['delivered', 'skipped', 'failed', 'unknown', 'deferred'].includes(outcome)) {
                        outcomeReason = `invalid-adapter-outcome:${String(outcome)}`;
                        outcome       = 'failed';
                    }

                    if (osascriptRotation && (dispatching.attemptTimeoutCount || 0) > 0 && outcome !== 'delivered' &&
                        isNewSeatSession(dispatching.seatHolder, readSeatHolder(dispatching.envelope.agentIdentity))) {
                        outcome       = 'delivered';
                        outcomeReason = ROTATION_TIMEOUT_CONFIRMED_DELIVERED;
                    }

                    if (osascriptRotation && outcome === 'unknown') {
                        const decision = evaluateRotationAttemptTimeout({
                            baseline      : dispatching.seatHolder,
                            holder        : readSeatHolder(dispatching.envelope.agentIdentity),
                            expired       : isRotationExpired(dispatching, clock()),
                            timeoutRetries: dispatching.attemptTimeoutCount || 0
                        });
                        outcome       = decision.action === 'defer' ? 'deferred' : decision.action;
                        outcomeReason = decision.outcomeReason;
                    }

                    if (outcome === 'deferred' && osascriptRotation) {
                        const deferred = evaluateRotationDeferredOutcome({
                            record: dispatching, outcomeReason, now: clock(), rotationRetryMs, appRetryMs
                        });
                        await watched.transition(record.recordKey, 'dispatching', deferred.state, {...deferred.patch, ...pendingGatePatch});
                        if (deferred.state === 'pending' && outcomeReason === ROTATION_ATTEMPT_TIMED_OUT && typeof result?.late?.then === 'function') {
                            const entry = {pending: true, result: null};
                            lateRotations.set(record.recordKey, entry);
                            result.late.then(lateResult => { if (lateRotations.get(record.recordKey) === entry) Object.assign(entry, {pending: false, result: lateResult ?? null}) });
                        }
                        logger[deferred.logLevel]?.(deferred.log);
                        if (deferred.retryMs != null) scheduleRotationRetry(deferred.retryMs);
                        continue;
                    }

                    if (outcome === 'deferred') {
                        const deferCount = (dispatching.deferCount || 0) + 1;

                        // ACP seats legitimately wait across multi-minute coding turns, login prompts, and
                        // host-service restarts; keep the record durable in `pending` without failing at
                        // the GUI `DEFER_BOUND` cap.
                        if (isAcpRoute) {
                            const retryDelayMs = Math.min(rotationRetryMs * Math.min(deferCount, 5), 5000);

                            await watched.transition(record.recordKey, 'dispatching', 'pending', {
                                deferCount,
                                deferredAt : new Date().toISOString(),
                                deferReason: outcomeReason || 'acp-session:deferred',
                                ...pendingGatePatch
                            });
                            scheduleRotationRetry(retryDelayMs);
                            continue;
                        }

                        if (deferCount > DEFER_BOUND) {
                            await watched.transition(record.recordKey, 'dispatching', 'failed', {
                                outcomeReason     : `defer-bound-exhausted:${outcomeReason || 'unknown'}`,
                                deferCount,
                                dispatchFinishedAt: new Date().toISOString()
                            });
                            logger.error?.(
                                `[Wake Receiver] wake EXHAUSTED ${record.subscriptionId} after ` +
                                `${deferCount} deferrals (${outcomeReason}); surfacing as failed — ` +
                                'the mailbox stays authoritative'
                            );
                            continue;
                        }

                        await watched.transition(record.recordKey, 'dispatching', 'pending', {
                            deferCount,
                            deferredAt : new Date().toISOString(),
                            deferReason: outcomeReason || 'unknown',
                            ...pendingGatePatch
                        });
                        logger.warn?.(
                            `[Wake Receiver] wake DEFERRED ${record.subscriptionId} (${outcomeReason}); ` +
                            `retrying in ${rotationRetryMs} ms (defer #${deferCount}/${DEFER_BOUND})`
                        );
                        scheduleRotationRetry();
                        continue;
                    }
                } catch (error) {
                    outcomeReason = error?.code || error?.name || 'adapter-error';
                    outcome       = isPrimarySessionRoute(dispatching.route) ? 'pending' : 'failed';
                    logger.error?.(`[Wake Receiver] adapter failed for ${record.subscriptionId}: ${outcomeReason}`);
                }

                const finishedAt = nowIso();
                await finishRecord(record.recordKey, 'dispatching', outcome, {
                    ...(outcomeReason ? {outcomeReason} : {}),
                    ...(expectedRecipient ? {expectedRecipient} : {}),
                    ...(outcome === 'pending' ? pendingGatePatch : {}),
                    ...(outcome === 'delivered' ? buildDeliveredPatch(dispatching, finishedAt, isPrimarySessionRoute(dispatching.route), nativeReceipt) : {})
                }, finishedAt);

                // A rotation decides whether a seat goes dark, so its end is one line beside its record.
                if (isSessionRotation(dispatching.envelope)) {
                    logger[outcome === 'delivered' ? 'log' : 'warn']?.(
                        `[Wake Receiver] rotation ${outcome} ${record.subscriptionId}${outcomeReason ? ` (${outcomeReason})` : ''}`
                    );
                }
            }
    };

    // Coalesce concurrent drain triggers (incoming POST /wake bursts, rotation retries, periodic timer)
    // to at most one trailing pass behind the pass currently running.
    const drain = () => {
        if (!runningDrain) {
            const current = withStateMutex(() => runDrainPass())
                .catch(error => {
                    logger.error?.(`[Wake Receiver] drain failed: ${error.message}`);
                })
                .finally(() => {
                    runningDrain = null;
                });
            runningDrain = current;
            return current;
        }

        if (!queuedDrain) {
            queuedDrain = runningDrain.then(() => {
                queuedDrain = null;
                return drain();
            });
        }

        return queuedDrain;
    };

    /**
     * @summary Retires terminal records past the retention window under the state mutex, so a move
     * never interleaves with a drain pass. A failed pass is logged and retried on the next interval.
     * @returns {Promise<Number|undefined>} Records retired, or `undefined` when the pass failed.
     */
    const prune = () => withStateMutex(() => track('prune', moved => state.pruneRecords({moved})))
        .then(retired => {
            retired > 0 && logger.log?.(`[Wake Receiver] retired ${retired} terminal record(s) past the retention window`);
            return retired
        })
        .catch(error => {
            logger.error?.(`[Wake Receiver] prune failed: ${error.message}`)
        });

    /**
     * @summary Transitions eligible pending `wake/digest` records whose source events are all durably
     * handled in Memory Core to `skipped`, serialized behind receiver drain passes and protecting any
     * active `primary-session` in-flight grant.
     * @param {Object} options
     * @param {String} options.subscriptionId
     * @param {Object} options.route
     * @param {Set<String>} options.settledSet
     * @returns {Promise<Number>} Count of records transitioned from `pending` to `skipped`.
     */
    const settleSubscriptionRecords = ({subscriptionId, route, settledSet}) => withStateMutex(async () => {
        if (settledSet.size === 0) return 0;

        const candidates = (await watched.list('pending')).filter(record =>
            record.subscriptionId === subscriptionId &&
            record.envelope?.subscriptionId === subscriptionId &&
            record.envelope?.agentIdentity === route.agentIdentity &&
            isSettleableWakeRecord(record) &&
            record.sourceEventIds.every(id => settledSet.has(id))
        );

        if (candidates.length === 0) return 0;

        const needsPrimaryFence = isPrimarySessionRoute(route) ||
            candidates.some(record => isPrimarySessionRoute(record.route));

        const applyTransitions = async protectedKeys => {
            let skippedCount = 0;

            for (const candidate of candidates) {
                if (protectedKeys?.has(candidate.recordKey)) continue;
                if (await finishRecord(candidate.recordKey, 'pending', 'skipped', {outcomeReason: SOURCE_EVENTS_HANDLED_REASON})) {
                    skippedCount++;
                }
            }

            return skippedCount;
        };

        if (!needsPrimaryFence) {
            return applyTransitions(null)
        }

        const seat = route.agentIdentity;
        if (!/^@[a-z0-9][a-z0-9-]*$/.test(seat || '')) return 0;

        const statePath = primarySessionStatePath(state.stateDir, seat);
        await fs.mkdir(path.dirname(statePath), {recursive: true, mode: 0o700});

        return withOutboxLock(statePath, async () => {
            const protectedKeys = await readProtectedPrimaryRecordKeys(statePath);
            if (protectedKeys === null) return 0;

            return applyTransitions(protectedKeys)
        }, antigravityOwnerLockOptions({family: route.adapterConfig?.primarySession?.family ?? null, stampOwner: false}))
    });

    const server = http.createServer(async (request, response) => {
        try {
            if (request.method !== 'POST' || (request.url !== '/wake' && request.url !== '/wake/settle')) {
                return writeJson(response, 404, {error: 'not-found'});
            }

            const subscriptionId = getHeader(request, 'x-neo-wake-subscription-id');
            const eventId        = getHeader(request, 'x-neo-wake-event-id');
            const schemaVersion  = getHeader(request, 'x-neo-wake-schema-version');
            const signature      = getHeader(request, 'x-neo-wake-signature');
            const route          = activeManifest.routes[subscriptionId];

            if (!route) return writeJson(response, 404, {error: 'unknown-subscription'});

            const rawBody = await readRawBody(request, maxBodyBytes);
            if (!verifyWakeSignature(rawBody, route.signingKey, signature)) {
                return writeJson(response, 401, {error: 'invalid-signature'});
            }

            let envelope;
            try {
                envelope = JSON.parse(rawBody.toString('utf8'));
            } catch {
                return writeJson(response, 400, {error: 'invalid-json'});
            }

            const isSettle = request.url === '/wake/settle';

            if (envelope?.eventId !== eventId ||
                envelope?.subscriptionId !== subscriptionId ||
                envelope?.agentIdentity !== route.agentIdentity ||
                envelope?.schemaVersion !== '1.0' ||
                schemaVersion !== envelope.schemaVersion ||
                (isSettle
                    ? envelope.eventType !== WAKE_SETTLE_EVENT_TYPE ||
                      routeAdmits(route) !== WAKE_DIGEST_EVENT_TYPE ||
                      !Array.isArray(envelope.payload?.settledSourceEventIds)
                    : envelope.eventType !== routeAdmits(route))
            ) {
                return writeJson(response, 409, {error: 'signed-route-mismatch'});
            }

            if (isSettle) {
                const settledSet   = new Set(envelope.payload.settledSourceEventIds.filter(isSettleableSourceEventId));
                const skippedCount = await settleSubscriptionRecords({subscriptionId, route, settledSet});

                writeJson(response, 200, {status: 'settled', skippedCount});
                if (skippedCount > 0) void drain();
                return;
            }
            // A rotation's identity is its receipt. Records are keyed by event id, so an id chosen
            // apart from the receipt would let one handover open two sessions.
            if (isSessionRotation(envelope) && !hasReceiptIdentity(envelope)) {
                return writeJson(response, 409, {error: 'rotation-receipt-mismatch'});
            }

            const sourceEventIds = Array.isArray(envelope?.payload?.sourceEventIds)
                ? envelope.payload.sourceEventIds
                : [];
            const acceptNowMs = clock();
            const accepted    = await watched.accept({
                subscriptionId,
                eventId,
                sourceEventIds,
                envelope,
                route     : toPublicRoute(route),
                acceptedAt: new Date(acceptNowMs).toISOString(),
                metadata  : deriveAcceptMetadata(envelope, acceptNowMs)
            });

            writeJson(response, accepted.status === 'accepted' ? 202 : 200, {
                status   : accepted.status,
                recordKey: accepted.record.recordKey
            });
            void drain();
        } catch (error) {
            const status = error.code === 'BODY_TOO_LARGE' ? 413 : 500;
            logger.error?.(`[Wake Receiver] request failed: ${error.message}`);
            writeJson(response, status, {error: status === 413 ? 'body-too-large' : 'receiver-error'});
        }
    });

    server.on('close', () => {
        clearInterval(watchdog);
        clearTimeout(rotationRetry);
        lateRotations.clear()
    });

    return {server, drain, prune, setManifest, track};
}

/**
 * @summary Starts the production receiver after manifest/state validation and crash recovery.
 * @param {Object} options
 * @param {String} options.manifestPath
 * @param {String} options.stateDir
 * @param {String} options.host Explicit IP literal on which the host receiver listens.
 * @param {Number} options.port
 * @param {Object} [options.logger=console]
 * @param {Number} [options.reconcileIntervalMs]
 * @param {Number} [options.drainIntervalMs=DRAIN_RETRY_INTERVAL_MS]
 * @param {Number} [options.pruneIntervalMs=RECORD_PRUNE_INTERVAL_MS]
 * @param {Function} [options.onStuck] A stuck step kills the process (`SIGKILL`), bypassing `uv__threadpool_cleanup` so the LaunchAgent restarts a fresh process.
 * @param {Object} [options.livenessOptions] Passed to `createReceiverLiveness` (`fsModule`, `readTimeoutMs`); a test seam.
 * @param {Object} [options.stepBoundsMs=STEP_BOUNDS_MS] Passed to `createWakeReceiver`; a test seam.
 * @param {Number} [options.watchdogIntervalMs=STEP_WATCHDOG_INTERVAL_MS] Passed to `createWakeReceiver`; a test seam.
 * @returns {Promise<{server:http.Server,state:WakeReceiverState,drain:Function}>}
 */
export async function startWakeReceiver({
    manifestPath,
    stateDir,
    host,
    port,
    logger = console,
    reconcileIntervalMs = MANIFEST_RECONCILE_INTERVAL_MS,
    drainIntervalMs     = DRAIN_RETRY_INTERVAL_MS,
    pruneIntervalMs     = RECORD_PRUNE_INTERVAL_MS,
    onStuck             = () => process.kill(process.pid, 'SIGKILL'),
    livenessOptions     = {},
    stepBoundsMs        = STEP_BOUNDS_MS,
    watchdogIntervalMs  = STEP_WATCHDOG_INTERVAL_MS
} = {}) {
    if (net.isIP(host) === 0) {
        throw new Error('Wake receiver requires an explicit IP-literal --host');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Wake receiver requires an integer --port in 1..65535');
    }

    // Captured from the SAME operation that produces the manifest below, never from a later stat.
    // Statting afterwards records whatever is on disk THEN, which may already be a newer file this
    // process never loaded — and the comparison would then read "unchanged" forever.
    const boot     = await loadManifestWithRevision(manifestPath, MANIFEST_READ_ATTEMPTS, logger);
    const manifest = boot.manifest;
    const state    = new WakeReceiverState({stateDir});

    await state.init();
    const unknownCount = await state.recoverInterrupted();
    if (unknownCount > 0) {
        logger.warn?.(`[Wake Receiver] terminalized ${unknownCount} interrupted dispatch(es) as unknown; mailbox remains authoritative.`);
    }

    const liveness = createReceiverLiveness({recordsDir: state.recordsDir, logger, ...livenessOptions});

    // Not awaited: an observation never gates the process it observes. Its read is bounded, and later
    // stamps queue behind it.
    void liveness.start();

    const {server, drain, prune, setManifest, track} = createWakeReceiver({
        manifest,
        manifestPath,
        state,
        logger,
        stepBoundsMs,
        watchdogIntervalMs,
        onAccepted: () => liveness.accepted(),
        // the stuck exit is recorded before the exit, so the restart can read why it happened
        onStuck   : stuck => {
            liveness.stuck(stuck);
            onStuck(stuck)
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
    });
    // Retire first, so the first drain lists only what the window keeps.
    await prune();
    await drain();

    /**
     * @summary Re-reads and revalidates the manifest, then swaps it in. Load failures leave the
     * serving routes untouched and are reported, because an unreadable or malformed file must never
     * empty a working route table — that turns a stale receiver into a dead one, mid-incident.
     * @returns {Promise<Number|null>} Route count now serving, or `null` when the reload was refused.
     */
    // The revision of the snapshot currently SERVED — not of whatever is on disk. They are separate
    // facts, and conflating them is how a receiver decides it is current while serving something else.
    // A REFUSED reload must not advance it, so the next sweep retries instead of treating a rejected
    // file as accepted.
    let servingRevision = boot.revision;

    // Every reload path — watcher, sweep, SIGHUP, direct caller — runs through this chain. Unserialized
    // reloads can complete out of order and let an OLDER parse win the final `setManifest`, rolling the
    // route table backwards with both callers reporting success.
    let reloadChain = Promise.resolve(null);

    /**
     * @summary Serializes a reload step onto the single swap chain.
     * @param {Function} step
     * @returns {Promise<Number|null>}
     */
    const serialize = step => {
        // A pass that settles stamps the sweep, so a chain that stopped advancing reads as stopped. The
        // stamp is inside the tracked pass: a write that hangs is a stuck pass, not a silent one.
        const watchedStep = () => track('reload', step().then(async result => (await liveness.swept(), result)));

        reloadChain = reloadChain.then(watchedStep, watchedStep);

        return reloadChain
    };

    /**
     * @summary Loads, revalidates and swaps in the manifest, recording the revision it accepted.
     *
     * Load failures leave the serving routes untouched and are reported, because an unreadable or
     * malformed file must never empty a working route table — that turns a stale receiver into a dead
     * one, mid-incident.
     * @returns {Promise<Number|null>} Route count now serving, or `null` when the reload was refused.
     */
    const applyReload = async () => {
        try {
            const {manifest: next, revision} = await loadManifestWithRevision(manifestPath, MANIFEST_READ_ATTEMPTS, logger),
                  count                      = setManifest(next);

            servingRevision = revision;

            logger.log?.(`[Wake Receiver] manifest reloaded; serving ${count} route(s).`);

            return count
        } catch (error) {
            logger.error?.(`[Wake Receiver] manifest reload REFUSED, keeping current routes: ${error.message}`);

            return null
        }
    };

    const reload = () => serialize(applyReload);

    /**
     * @summary Reloads only when the manifest on disk differs from the one being served.
     *
     * Both triggers below funnel through here, so a duplicated watch event costs a `stat` rather than
     * a redundant parse-and-swap, and the periodic sweep stays free when nothing has changed.
     * @returns {Promise<Number|null>} Route count now serving, or `null` when nothing was reloaded.
     */
    const reloadIfChanged = () => serialize(async () => {
        const revision = await readManifestRevision(manifestPath);

        // Absent is what an atomic rename looks like from the outside, mid-publish. Keep serving and
        // let the next event or sweep settle it — an unreadable moment must never empty a route table.
        if (revision === null || revision === servingRevision) return null;

        return applyReload()
    });

    let debounceTimer = null;

    const onManifestEvent = () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => { void reloadIfChanged() }, MANIFEST_WATCH_DEBOUNCE_MS);
        debounceTimer.unref?.();
    };

    // Watch the DIRECTORY, not the file. The generator publishes by atomic rename, which replaces the
    // inode — a watch bound to the old file goes quiet after the first publish, which is precisely the
    // publish this exists to notice.
    let watcher = null;

    try {
        watcher = watch(path.dirname(manifestPath), (eventType, filename) => {
            if (!filename || filename === path.basename(manifestPath)) onManifestEvent();
        });
        watcher.on('error', error => {
            logger.warn?.(`[Wake Receiver] manifest watch error, falling back to the periodic sweep: ${error.message}`);
        });
        watcher.unref?.();
    } catch (error) {
        // A platform that cannot watch still reloads on the sweep. Degraded, not deaf.
        logger.warn?.(`[Wake Receiver] manifest watch unavailable, relying on the periodic sweep: ${error.message}`);
    }

    // Reconcile sweep, context-gate flush clock (DRAIN_RETRY_INTERVAL_MS), and terminal-record pruning.
    const timers = [
        startUnrefInterval(() => { void reloadIfChanged() }, reconcileIntervalMs),
        startUnrefInterval(() => { void drain() },           drainIntervalMs),
        startUnrefInterval(() => { void prune() },           pruneIntervalMs)
    ];

    /**
     * @summary Releases only the filesystem watcher, leaving the periodic sweep running.
     *
     * Separate from full teardown so the missed-event path can be exercised for real: a test that
     * stopped both would disable the very mechanism it means to prove.
     * @returns {void}
     */
    const stopManifestWatcher = () => {
        clearTimeout(debounceTimer);
        watcher?.close();
        watcher = null;
    };

    /**
     * @summary Releases the watcher, the sweep, and the gate's drain retry timer. Callers that own
     * the process lifetime (tests, a supervisor) need a way to stop them; the daemon itself never
     * calls this.
     * @returns {Promise} Settles when the pass already in flight, and its liveness stamp, have finished.
     */
    const stopWatchingManifest = () => {
        stopManifestWatcher();
        timers.forEach(clearInterval);

        return reloadChain
    };

    // SIGHUP stays. It is the documented escape hatch and the delivered contract of the predecessor
    // that shipped it; what changes is that nobody has to remember it. A seat runs the generator and
    // its route serves — without the restart that an incident is most likely to have forbidden.
    process.on('SIGHUP', () => { void reload() });

    logger.log?.(
        `[Wake Receiver] listening on http://${host}:${port}/wake — manifest changes reload automatically ` +
        `(watch + ${reconcileIntervalMs / 1000}s sweep); SIGHUP still forces one`
    );

    return {server, state, drain, prune, reload, reloadIfChanged, stopManifestWatcher, stopWatchingManifest};
}

/**
 * @summary Reads a collision-resistant identity for the manifest currently on disk, or `null` when it
 * cannot be stat'ed.
 *
 * Modification time alone is not an identity: two atomic publishes can land inside one clock tick and
 * alias to the same value, so a genuinely new route table reads as "unchanged" and is never adopted.
 * The publisher writes a temporary file and renames it, so the **inode** differs on every publish and
 * is what actually discriminates; size is included because it is free and separates same-inode rewrites.
 * @param {String} manifestPath
 * @returns {Promise<String|null>}
 * @private
 */
async function readManifestRevision(manifestPath) {
    try {
        const {mtimeMs, size, ino} = await fs.stat(manifestPath);

        return `${mtimeMs}:${size}:${ino}`
    } catch {
        return null
    }
}

/**
 * @summary Loads and validates the manifest, returning it with the revision it was read from.
 *
 * The revision is captured around the read and confirmed afterwards: a publish landing mid-read would
 * otherwise attach the incoming file's identity to the outgoing file's content, and every later
 * comparison would agree that a stale table is current. A mismatch throws, so the caller keeps serving
 * and retries — the same fail-safe an unreadable file already gets.
 * @param {String} manifestPath
 * @returns {Promise<{manifest:Object,revision:String}>}
 * @private
 */
async function loadManifestWithRevision(manifestPath, attempts = MANIFEST_READ_ATTEMPTS, logger = console) {
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
        const revision = await readManifestRevision(manifestPath),
              manifest = await loadWakeReceiverManifest(manifestPath, {logger}),
              after    = await readManifestRevision(manifestPath);

        if (revision !== null && revision === after) {
            return {manifest, revision}
        }

        // A publish landed mid-read. Retrying in-place matters most at BOOT, where there is no later
        // trigger to fall back on — an unlucky moment must not be fatal, and a republish is finite.
        lastError = new Error('Wake receiver manifest changed while being read');
    }

    throw lastError
}

/**
 * @summary Reads one bounded request body as exact bytes for HMAC verification.
 * @param {http.IncomingMessage} request
 * @param {Number} maxBodyBytes
 * @returns {Promise<Buffer>}
 * @private
 */
async function readRawBody(request, maxBodyBytes) {
    const chunks = [];
    let   size   = 0;

    for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBodyBytes) {
            const error = new Error('Wake request body exceeds configured limit');
            error.code  = 'BODY_TOO_LARGE';
            throw error;
        }
        chunks.push(chunk);
    }

    return Buffer.concat(chunks);
}

/**
 * @summary Reads a single-valued request header.
 * @param {http.IncomingMessage} request
 * @param {String} name
 * @returns {String}
 * @private
 */
function getHeader(request, name) {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value || '';
}

/**
 * @summary Writes a compact JSON response.
 * @param {http.ServerResponse} response
 * @param {Number} statusCode
 * @param {Object} value
 * @private
 */
function writeJson(response, statusCode, value) {
    if (response.headersSent || response.destroyed) return;

    const body = JSON.stringify(value);
    response.writeHead(statusCode, {
        'content-type'  : 'application/json',
        'content-length': Buffer.byteLength(body)
    });
    response.end(body);
}

/**
 * @summary Parses required production CLI flags without hidden deployment-path defaults.
 * @param {String[]} argv
 * @returns {{manifestPath:String,stateDir:String,host:String,port:Number}}
 */
export function parseWakeReceiverArgs(argv = process.argv.slice(2)) {
    const read = name => {
        const index = argv.indexOf(name);
        return index >= 0 ? argv[index + 1] : undefined;
    };

    return {
        manifestPath: read('--manifest'),
        stateDir    : read('--state-dir'),
        host        : read('--host'),
        port        : Number(read('--port'))
    };
}

/**
 * @summary The production receiver's logger. Each line carries its time, pid and level in the shape the other
 * Agent OS daemons write (`[ISO] [PID:n] [LEVEL] message`): under launchd the console is the receiver's only
 * log, and a line without a time cannot be tied to the record it explains.
 * @param {Object} [options]
 * @param {Object} [options.target=console] Where the lines go.
 * @param {Function} [options.now=Date.now] Clock.
 * @param {Number} [options.pid=process.pid]
 * @returns {{log: Function, warn: Function, error: Function}}
 */
export function createReceiverLogger({target = console, now = Date.now, pid = process.pid} = {}) {
    const line = (level, args) => `[${new Date(now()).toISOString()}] [PID:${pid}] [${level}] ${format(...args)}`;

    return {
        log  : (...args) => target.log(line('INFO', args)),
        warn : (...args) => target.warn(line('WARN', args)),
        error: (...args) => target.error(line('ERROR', args))
    }
}

if (isEntryModule(import.meta.url)) {
    const logger = createReceiverLogger();

    startWakeReceiver({...parseWakeReceiverArgs(), logger}).catch(error => {
        logger.error(`[Wake Receiver] fatal: ${error.message}`);
        process.exit(1);
    });
}
