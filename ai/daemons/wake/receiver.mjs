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
    probeSessionContext,
    readScreenLocked as readHostScreenLocked
} from './localWakeAdapters.mjs';
import {
    ROTATION_ACTIVATION_LOST,
    ROTATION_EXPIRED,
    ROTATION_FRONT_LOST,
    ROTATION_MAX_ACTIVATION_LOSSES,
    ROTATION_MAX_AGE_MS,
    ROTATION_MAX_SYSTEM_EVENTS_DEFERS,
    ROTATION_RETRY_MS,
    ROTATION_SCREEN_LOCKED,
    ROTATION_SUPERSEDED,
    SESSION_ROTATE_EVENT_TYPE,
    SYSTEM_EVENTS_RECYCLED,
    SYSTEM_EVENTS_UNAVAILABLE,
    WAKE_DIGEST_EVENT_TYPE,
    hasReceiptIdentity,
    isRotationExpired,
    isSessionRotation,
    routeAdmits,
    seatHolderKey
} from './sessionRotation.mjs';
import {isEntryModule}                                                        from '../../services/shared/isEntryModule.mjs';
import {
    ACTIVE_TURN_ADAPTER_DEPENDENCY,
    ACTIVE_TURN_UNAVAILABLE_REASON,
    hasPrimaryWakeRecipient,
    isBatchCapablePrimaryFamily,
    MAX_PRIMARY_WAKE_BATCH_EVENTS,
    MAX_URGENT_SPOOL_CANDIDATES,
    SPOOL_CONTENTION_REASONS,
    isUrgentWakeRecord,
    primaryWakeSpoolPath,
    readPrimaryWakeBatchReceipt,
    primaryWakeSeatForAddress,
    stagePrimaryWake,
    urgentPrimaryWakeSpoolPath
} from './primaryWakeSpool.mjs';
import {readNativeWakeOptIn, readPrivateWakeJson} from './nativeWakeEnrollment.mjs';
import {withOutboxLock}                           from './outboxLock.mjs';
import {readPrimarySessionWake}                   from './primarySessionWake.mjs';
import {CODEX_HOOK_LAUNCHER_NAME} from '../../services/fleet/codexHookLauncher.mjs';
import {
    SOURCE_EVENTS_HANDLED_REASON,
    WAKE_SETTLE_EVENT_TYPE,
    isSettleableSourceEventId,
    isSettleableWakeRecord,
    isUrgentWakeEnvelope
} from '../../services/memory-core/wakeCoalescePolicy.mjs';

export {SOURCE_EVENTS_HANDLED_REASON, WAKE_SETTLE_EVENT_TYPE};

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

function isSeatId(value) {
    return typeof value === 'string' && /^(?!\.{1,2}$)(?!-)[a-z0-9._-]{1,100}$/.test(value)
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

        if (typeof slot.recordKey === 'string' && slot.recordKey.length > 0) {
            protectedKeys.add(slot.recordKey)
        }

        if (Array.isArray(slot.members)) {
            for (const member of slot.members) {
                if (typeof member?.recordKey === 'string' && member.recordKey.length > 0) {
                    protectedKeys.add(member.recordKey)
                }
            }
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
 * Dialog-gate bound: how many times a wake deferred for a pending interactive prompt may
 * re-park before it exhausts into an observable failure. Dialogs are transient (seconds to
 * minutes), so the default covers a pending question across many drain cycles; a seat parked on a
 * dialog for good surfaces as `dialog-defer-bound-exhausted` rather than parking silently.
 * @type {Number}
 */
const DIALOG_DEFER_BOUND = 20;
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
    'primary-session'
]);
/**
 * How long one receiver step may stay unsettled before the process counts as stuck. A promise that
 * never settles throws nothing, so its age is the only signal it leaves. A dispatch is bounded by its
 * route's own `attemptTimeoutMs`, which the adapter already races, so `dispatch` here is only the
 * settlement headroom on top of it.
 * @type {Object<String, Number>}
 */
const STEP_BOUNDS_MS            = {accept: 15 * 1000, reload: 15 * 1000, drain: 60 * 1000, dispatch: 30 * 1000, prune: 60 * 1000};
const STEP_WATCHDOG_INTERVAL_MS = 5 * 1000;

/**
 * @summary Loads a 0600 route manifest without leaking signing keys into logs or state records.
 *
 * @param {String} manifestPath Absolute JSON manifest path.
 * @param {Object} [options={}]
 * @param {Object} [options.fsModule=fs] Filesystem adapter (`stat`, `readFile`).
 * @returns {Promise<Object>}
 */
export async function loadWakeReceiverManifest(manifestPath, {fsModule = fs} = {}) {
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

    for (const [subscriptionId, route] of Object.entries(manifest.routes)) {
        if (!subscriptionId.startsWith('WAKE_SUB:')) {
            throw new Error(`Wake receiver route '${subscriptionId}' requires a WAKE_SUB subscription id`);
        }
        if (typeof route?.signingKey !== 'string' || route.signingKey.length < 32) {
            throw new Error(`Wake receiver route '${subscriptionId}' requires a signingKey`);
        }
        if (typeof route?.agentIdentity !== 'string' || route.agentIdentity.length === 0) {
            throw new Error(`Wake receiver route '${subscriptionId}' requires an agentIdentity`);
        }
        if (!route.harnessTargetMetadata || typeof route.harnessTargetMetadata !== 'object') {
            throw new Error(`Wake receiver route '${subscriptionId}' requires harnessTargetMetadata`);
        }
        const metadata = route.harnessTargetMetadata;
        const adapter  = metadata.adapter || (process.platform === 'darwin' ? 'osascript' : 'tmux');

        if (!PRODUCTION_ADAPTERS.has(adapter)) {
            throw new Error(`Wake receiver route '${subscriptionId}' has unsupported production adapter '${adapter}'`);
        }
        if (
            !Number.isFinite(route.adapterConfig?.attemptTimeoutMs) ||
            route.adapterConfig.attemptTimeoutMs <= 0 ||
            route.adapterConfig.attemptTimeoutMs > 300_000
        ) {
            throw new Error(`Wake receiver route '${subscriptionId}' requires positive adapterConfig.attemptTimeoutMs`);
        }
        if (route.adapterConfig?.contextGate !== undefined) {
            const gate = route.adapterConfig.contextGate;

            if (
                !Number.isInteger(gate?.maxContextTokens)  || gate.maxContextTokens <= 0 ||
                !Number.isInteger(gate?.warnContextTokens) || gate.warnContextTokens <= 0 ||
                gate.warnContextTokens > gate.maxContextTokens
            ) {
                throw new Error(
                    `Wake receiver route '${subscriptionId}' has an invalid adapterConfig.contextGate ` +
                    `(requires positive integers with warnContextTokens <= maxContextTokens)`
                );
            }
            if (gate.activeWithinMs !== undefined && (!Number.isInteger(gate.activeWithinMs) || gate.activeWithinMs <= 0)) {
                throw new Error(
                    `Wake receiver route '${subscriptionId}' has an invalid adapterConfig.contextGate.activeWithinMs ` +
                    `(requires a positive integer when present)`
                );
            }
        }
        if (adapter === 'codex-app-server' && (
            metadata.appName !== 'Codex' ||
            typeof route.adapterConfig.codexBinary !== 'string' ||
            route.adapterConfig.codexBinary.length === 0
        )) {
            throw new Error(`Wake receiver route '${subscriptionId}' requires Codex app metadata and adapterConfig.codexBinary`);
        }
        if (adapter === 'primary-session') {
            const config   = route.adapterConfig?.primarySession,
                  fields   = ['instanceHome', 'appBundle', 'agentId', 'family', 'projectId', 'projectRoot', 'hookNodePath', 'hookModulePath', 'hookLauncherPath'],
                  absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value && value !== path.parse(value).root,
                  seat     = primaryWakeSeatForAddress({family:config?.family,instanceAddress:metadata.instanceAddress,agentId:config?.agentId});

            if (!config || typeof config !== 'object' || Array.isArray(config) ||
                Object.keys(config).some(key => !fields.includes(key)) ||
                !['codex-desktop', 'antigravity'].includes(config.family) ||
                !absolute(config.instanceHome) || !absolute(config.appBundle) ||
                (config.family === 'codex-desktop' && (!absolute(config.hookNodePath) || !absolute(config.hookModulePath) ||
                    (config.hookLauncherPath !== undefined && (!absolute(config.hookLauncherPath) || path.basename(config.hookLauncherPath) !== CODEX_HOOK_LAUNCHER_NAME)))) ||
                (config.family === 'antigravity' && (config.hookNodePath !== undefined || config.hookModulePath !== undefined || config.hookLauncherPath !== undefined)) ||
                !isSeatId(config.agentId) ||
                !/^@[a-z0-9][a-z0-9-]*$/.test(route.agentIdentity) ||
                (config.projectRoot !== undefined && !absolute(config.projectRoot)) ||
                (config.projectId !== undefined && (typeof config.projectId !== 'string' || !config.projectId)) ||
                metadata.addressType !== 'userDataDir' || seat?.instanceHome !== config.instanceHome ||
                route.admits !== WAKE_DIGEST_EVENT_TYPE) {
                throw new Error(`Wake receiver route '${subscriptionId}' has invalid primary-session admission`);
            }
        }
        if (adapter === 'tmux' && metadata.addressType !== 'webhookUrl') {
            const tmuxSession = metadata.addressType === 'tmuxSession'
                ? metadata.instanceAddress
                : metadata.tmuxSession;
            if (typeof tmuxSession !== 'string' || tmuxSession.length === 0) {
                throw new Error(`Wake receiver route '${subscriptionId}' requires an explicit tmux session`);
            }
        }
        if (metadata.addressType === 'webhookUrl') {
            let webhookUrl;

            try {
                webhookUrl = new URL(metadata.instanceAddress);
            } catch {
                throw new Error(`Wake receiver route '${subscriptionId}' requires a valid webhookUrl instanceAddress`);
            }
            if (!LOOPBACK_HOSTS.has(webhookUrl.hostname)) {
                throw new Error(`Wake receiver route '${subscriptionId}' webhookUrl must stay loopback-only`);
            }
        }
        if (adapter === 'osascript' && (
            !['Antigravity', 'Claude', 'Codex', 'OpenCode'].includes(metadata.appName) ||
            (metadata.appName === 'Codex' && !metadata.focusSeedKey)
        )) {
            throw new Error(`Wake receiver route '${subscriptionId}' has incomplete osascript target metadata`);
        }
        if (route.admits !== undefined && ![WAKE_DIGEST_EVENT_TYPE, SESSION_ROTATE_EVENT_TYPE].includes(route.admits)) {
            throw new Error(`Wake receiver route '${subscriptionId}' admits unsupported envelope type '${route.admits}'`);
        }
        // A rotation types a whole prompt into a window and submits it, so it is never aimed at a window
        // chosen by app name: the route must name the seat's own instance.
        if (route.admits === SESSION_ROTATE_EVENT_TYPE && (
            adapter !== 'osascript' ||
            !['userDataDir', 'pid'].includes(metadata.addressType) ||
            typeof metadata.instanceAddress !== 'string' || metadata.instanceAddress.length === 0
        )) {
            throw new Error(`Wake receiver route '${subscriptionId}' admits ${SESSION_ROTATE_EVENT_TYPE} only on an instance-addressed osascript route`);
        }
    }

    return manifest;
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
    readNativeOptIn    = readNativeWakeOptIn,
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

    const withStateMutex = task => {
        const next = stateMutex.then(task, task);
        stateMutex = next.catch(() => {});
        return next
    };

    const inFlight = new Set();

    // A deferred rotation is asked again within about a second rather than at the next periodic
    // re-drain, so the pause it waits for is the first one, not the first one a minute later.
    const scheduleRotationRetry = () => {
        if (rotationRetry) return;
        rotationRetry = setTimeout(() => { rotationRetry = null; void drain() }, rotationRetryMs);
        rotationRetry.unref?.()
    };

    // The session that holds a Claude seat ({@link seatHolderKey}), read synchronously so the adapter can
    // ask again right before its fresh-session keystroke; `null` when the record is missing or unreadable.
    const readSeatHolder = identity => {
        if (!listenerStateDir || typeof identity !== 'string') return null;

        try {
            return seatHolderKey(JSON.parse(readFileSync(path.join(listenerStateDir, `${identity.replace(/^@/, '')}.json`), 'utf8')))
        } catch {
            return null
        }
    };

    /**
     * @summary Holds a step under the watchdog until it settles.
     * @param {String} step A {@link STEP_BOUNDS_MS} key.
     * @param {Promise} promise
     * @param {Number} [boundMs=stepBoundsMs[step]]
     * @param {String} [subscriptionId] The route a dispatch serves, named if it sticks.
     * @returns {Promise} The same outcome.
     */
    const track = (step, promise, boundMs = stepBoundsMs[step], subscriptionId) => {
        const entry = {step, boundMs, subscriptionId, startedAt: Date.now()};

        inFlight.add(entry);

        return Promise.resolve(promise).finally(() => inFlight.delete(entry))
    };

    // Reports the first step that outlives its bound, once. A stuck step leaves nothing to catch, and
    // its owner is the supervisor: the production `onStuck` exits so the LaunchAgent restarts a fresh process.
    const watchdog = setInterval(() => {
        const now = Date.now();

        for (const {step, boundMs, subscriptionId, startedAt} of inFlight) {
            if (now - startedAt > boundMs) {
                clearInterval(watchdog);
                logger.error?.(`[Wake Receiver] STUCK: ${step}${subscriptionId ? ` for ${subscriptionId}` : ''} unsettled for ${now - startedAt} ms (bound ${boundMs} ms)`);
                onStuck?.({step, subscriptionId, ageMs: now - startedAt});
                return
            }
        }
    }, watchdogIntervalMs);

    watchdog.unref?.();

    // Every state call below runs under the watchdog.
    const watched = {
        accept    : options   => track('accept', state.accept(options)).then(accepted => (onAccepted?.(), accepted)),
        list      : filter    => track('drain', state.list(filter)),
        transition: (...args) => track('drain', state.transition(...args))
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
                          const spoolPath = isOrdinary
                              ? primaryWakeSpoolPath(state.stateDir, seat)
                              : urgentPrimaryWakeSpoolPath(state.stateDir, seat);
                          const pointer = await track('drain', readSpoolPointer(spoolPath)).catch(() => null);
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
                          const statePath = path.join(state.stateDir, 'primary-sessions', `${seat.slice(1)}.json`);
                          sessionStateBySeat.set(seat, await track('drain', readPrimarySessionWake({statePath})).catch(() => null));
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
                const oldNative = record.route?.harnessTargetMetadata?.adapter === 'primary-session',
                      receipt   = oldNative && await track('drain',readPrimaryWakeBatchReceipt(record,state.stateDir,batchReceipts)).catch(() => null);
                if (receipt) {
                    const finishedAt = new Date(clock()).toISOString();
                    await watched.transition(record.recordKey,'pending','delivered',{
                        expectedRecipient     : receipt.recipient,
                        recipientObservedAt   : receipt.recipientObservedAt || finishedAt,
                        waitStage             : 'delivered',
                        hostStagedAt          : record.hostStagedAt || finishedAt,
                        namedDependency       : null,
                        blockedByWake         : null,
                        holdStartedAt         : null,
                        lastTranscriptGrowthAt: null,
                        dispatchFinishedAt    : finishedAt,
                        ...(receipt.acknowledged === false ? {acknowledged:false} : {})
                    });
                } else {
                    remaining.push(record);
                }
            }

            for (const record of remaining) {
                // Only a presently admitted route may send a native wake. A legacy pending snapshot may
                // adopt the native route, but a native snapshot is never downgraded back to GUI typing.
                const current   = activeManifest.routes[record.subscriptionId],
                      oldNative = record.route?.harnessTargetMetadata?.adapter === 'primary-session',
                      newNative = current?.harnessTargetMetadata?.adapter === 'primary-session';
                if (oldNative || newNative) {
                    if (!current || current.agentIdentity !== record.route?.agentIdentity ||
                        current.agentIdentity !== record.envelope?.agentIdentity ||
                        record.envelope?.subscriptionId !== record.subscriptionId ||
                        record.envelope?.eventType !== WAKE_DIGEST_EVENT_TYPE || !newNative) {
                        await watched.transition(record.recordKey, 'pending', 'pending', {
                            deferReason           : 'primary-session-route-unavailable',
                            holdStartedAt         : null,
                            lastTranscriptGrowthAt: null
                        });
                        continue;
                    }
                }
                if (newNative && isSpoolContended(record)) {
                    const seat       = current.agentIdentity,
                          isOrdinary = record.deferReason === 'earlier native wake outstanding',
                          isUrgent   = record.deferReason === 'earlier urgent native wake outstanding',
                          blockerKey = isOrdinary
                              ? normalBlockerBySeat.get(seat)
                              : urgentBlockerBySeat.get(seat);

                    if (blockerKey && record.blockedByWake === blockerKey &&
                        !((isOrdinary || isUrgent) && await shouldReevaluateContendedWaiter(seat, current, record, isOrdinary))) {
                        continue;
                    }
                }
                // A rotation waiting on a locked screen stays as it is while the lock holds: no claim, no
                // write, no log. Its first locked pass recorded the lock and the seat's holder, and the first
                // pass after the unlock runs every fence again.
                if (isSessionRotation(record.envelope) && record.deferReason === ROTATION_SCREEN_LOCKED &&
                    !isRotationExpired(record, clock()) && readScreenLocked() === true) {
                    scheduleRotationRetry();
                    continue;
                }

                const dispatching = await watched.transition(record.recordKey, 'pending', 'dispatching', {
                    dispatchStartedAt: new Date().toISOString(),
                    ...(newNative ? {route: {agentIdentity: current.agentIdentity, harnessTargetMetadata: current.harnessTargetMetadata,
                        adapterConfig: current.adapterConfig}} : {})
                });
                if (!dispatching) continue;

                // Read once per pass: a locked screen parks the rotation below, after the holder fence.
                const screenLocked = isSessionRotation(dispatching.envelope) ? readScreenLocked() : null;

                // A rotation past its deadline is never typed (`rotationDeadline`).
                if (isSessionRotation(dispatching.envelope) && isRotationExpired(dispatching, clock())) {
                    await watched.transition(record.recordKey, 'dispatching', 'failed', {
                        outcomeReason     : ROTATION_EXPIRED,
                        dispatchFinishedAt: new Date(clock()).toISOString()
                    });
                    logger.error?.(
                        `[Wake Receiver] rotation EXPIRED ${record.subscriptionId}: not typed by its hold's end, or ` +
                        `${ROTATION_MAX_AGE_MS} ms after its accept without a hold; failed without a keystroke`
                    );
                    continue;
                }

                // The holder fence: a rotation's first attempt records which session holds the seat (`null` when
                // none is readable), and an attempt that finds any other holder, a first one included, fails
                // without a keystroke. The adapter asks again after its last await, and the script re-reads the
                // holder right before Cmd+N.
                let rotationGuard, rotationHolder;

                if (isSessionRotation(dispatching.envelope)) {
                    const identity = dispatching.envelope.agentIdentity,
                          holder   = readSeatHolder(identity),
                          baseline = dispatching.seatHolder === undefined ? holder : dispatching.seatHolder;

                    if (holder !== baseline) {
                        await watched.transition(record.recordKey, 'dispatching', 'failed', {
                            outcomeReason     : ROTATION_SUPERSEDED,
                            dispatchFinishedAt: new Date(clock()).toISOString()
                        });
                        logger.error?.(
                            `[Wake Receiver] rotation SUPERSEDED ${record.subscriptionId}: another session holds ` +
                            `${identity} since the first attempt; failed without a keystroke`
                        );
                        continue;
                    }

                    dispatching.seatHolder = baseline ?? null;
                    rotationGuard          = () => readSeatHolder(identity) !== (baseline ?? null) ? ROTATION_SUPERSEDED : null;
                    // The script re-checks the same fact before Cmd+N: the baseline's session, or the record's
                    // absence when the first attempt found none.
                    rotationHolder         = listenerStateDir
                        ? {path: path.join(listenerStateDir, `${identity.replace(/^@/, '')}.json`), sessionId: typeof baseline === 'string' ? baseline.split('#')[0] : null}
                        : null;
                }

                // A locked screen keeps the front from every window, so the rotation waits for the unlock with
                // its holder's baseline kept, and is asked again within about a second.
                if (screenLocked === true) {
                    const holdUntil = dispatching.envelope.payload?.holdUntil;

                    await watched.transition(record.recordKey, 'dispatching', 'pending', {
                        deferredAt : new Date(clock()).toISOString(),
                        deferReason: ROTATION_SCREEN_LOCKED,
                        seatHolder : dispatching.seatHolder
                    });
                    if (dispatching.deferReason !== ROTATION_SCREEN_LOCKED) {
                        logger.warn?.(
                            `[Wake Receiver] rotation WAITING ${record.subscriptionId}: the screen is locked; it ` +
                            `types after the unlock${holdUntil ? `, never past ${holdUntil}` : `, inside ${ROTATION_MAX_AGE_MS} ms of its accept`}`
                        );
                    }
                    scheduleRotationRetry();
                    continue;
                }

                // The context gate: after the non-idempotency marker, before the adapter runs.
                // A defer returns the record to `pending` — the wake waits for the target session
                // to compact or rotate; the mailbox stays the authority, so nothing is ever lost.
                // A rotation is exempt: it exists because the session is full, so a size read
                // could only hold it back from the one act that empties it.
                const gateConfig        = dispatching.route?.adapterConfig?.contextGate;
                let   contextGateWarned = Boolean(dispatching.contextGateWarned);

                if (gateConfig && contextProbe && !isSessionRotation(dispatching.envelope)) {
                    const probe = await track('drain', contextProbe(dispatching)).catch(() => null);
                    const gate  = evaluateContextGate({
                        probe,
                        maxContextTokens : gateConfig.maxContextTokens,
                        warnContextTokens: gateConfig.warnContextTokens,
                        activeWithinMs   : gateConfig.activeWithinMs,
                        idleOnly         : isIdleOnlyEnvelope(dispatching.envelope)
                    });

                    // The active-session skip: an idle-only wake exists to end an idle stretch, and a
                    // probe that shows the session working says there is none to end. Terminal, not
                    // deferred — a nudge parked until the seat goes quiet would land on a seat that
                    // already moved; the detector raises a fresh one when the next stretch comes. A
                    // wake carrying any content (a message, a GitHub notification pulse) never skips.
                    if (gate.action === 'skip') {
                        await watched.transition(record.recordKey, 'dispatching', 'skipped', {
                            outcomeReason         : `context-gate:${gate.gateOutcome}`,
                            lastGateOutcome       : gate.gateOutcome,
                            probedContextTokens   : gate.contextTokens,
                            holdStartedAt         : null,
                            lastTranscriptGrowthAt: null,
                            dispatchFinishedAt    : new Date().toISOString()
                        });
                        logger.log?.(
                            `[Wake Receiver] context gate SKIPPED ${record.subscriptionId}: idle-only wake, ` +
                            `session active ${gate.activeAgoMs} ms ago (within ${gateConfig.activeWithinMs} ms); no idle stretch to end`
                        );
                        continue;
                    }

                    if (gate.action === 'defer') {
                        const deferCount = (dispatching.deferCount || 0) + 1;

                        await watched.transition(record.recordKey, 'dispatching', 'pending', {
                            deferCount,
                            deferredAt            : new Date().toISOString(),
                            deferReason           : `context-gate:${gate.contextTokens}>${gateConfig.maxContextTokens}`,
                            lastGateOutcome       : gate.gateOutcome,
                            probedContextTokens   : gate.contextTokens,
                            holdStartedAt         : null,
                            lastTranscriptGrowthAt: null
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
                        dispatching.envelope = {
                            ...dispatching.envelope,
                            payload: {
                                ...dispatching.envelope?.payload,
                                sessionContext: {
                                    contextTokens   : gate.contextTokens,
                                    maxContextTokens: gateConfig.maxContextTokens
                                }
                            }
                        };
                    }

                    if (gate.gateOutcome === 'unknown') {
                        if (!contextGateWarned) {
                            logger.warn?.(
                                `[Wake Receiver] context gate could not probe ${record.subscriptionId}; ` +
                                `delivering fail-open (never silently withheld)`
                            );
                            contextGateWarned = true;
                        }
                    } else if (gate.gateOutcome === 'warn') {
                        logger.warn?.(
                            `[Wake Receiver] context gate warns ${record.subscriptionId}: session at ` +
                            `${gate.contextTokens} tokens, defers above ${gateConfig.maxContextTokens}; delivering`
                        );
                    }
                }

                const pendingGatePatch = contextGateWarned ? {contextGateWarned: true} : {};
                let   outcome          = 'failed';
                let outcomeReason;
                let expectedRecipient;
                let nativeRecipientObservedAt = null;
                let nativeUnacknowledged      = false;

                // A manifest can change while context probing awaited. Do not let a captured GUI
                // snapshot type after that route has been cut over to native delivery.
                if (activeManifest.routes[record.subscriptionId] !== current) {
                    await watched.transition(record.recordKey, 'dispatching', 'pending', {
                        deferReason           : 'route-changed-before-dispatch',
                        holdStartedAt         : null,
                        lastTranscriptGrowthAt: null,
                        ...pendingGatePatch
                    });
                    continue;
                }

                try {
                    // An adapter returns either a bare outcome string or `{outcome, outcomeReason}`.
                    // The reason channel lets a terminal failure name its cause without throwing —
                    // throwing would change the retry semantics, and the cause belongs on the record
                    // regardless of how the adapter chose to end.
                    const native   = dispatching.route?.harnessTargetMetadata?.adapter === 'primary-session';
                    const metadata = dispatching.route?.harnessTargetMetadata;
                    if (native) {
                        const config = dispatching.route?.adapterConfig?.primarySession;
                        let enrollment;
                        try { enrollment = manifestPath && await readNativeOptIn({manifestPath, agentId: config?.agentId, family: config?.family}) }
                        catch { /* unavailable enrollment must hold, never fall back */ }
                        if (!enrollment || enrollment.stateDir !== state.stateDir) {
                            await watched.transition(record.recordKey, 'dispatching', 'pending', {
                                deferReason           : 'primary-session-enrollment-unproven',
                                holdStartedAt         : null,
                                lastTranscriptGrowthAt: null,
                                ...pendingGatePatch
                            });
                            continue;
                        }
                    }
                    if (!native && !isSessionRotation(dispatching.envelope) && manifestPath && metadata?.adapter === 'osascript' &&
                        ['Codex', 'Antigravity'].includes(metadata.appName) && metadata.addressType === 'userDataDir') {
                        const family = metadata.appName === 'Codex' ? 'codex-desktop' : 'antigravity',
                              seat   = primaryWakeSeatForAddress({family,instanceAddress:path.normalize(metadata.instanceAddress || ''),allowUnmatchedProfile:true}), agentId = seat?.agentId;
                        if (seat) {
                            let optIn;
                            try {
                                const optPath = path.join(path.dirname(manifestPath), 'primary-session-seats', `${agentId}.json`);
                                const exists  = await fs.lstat(optPath).then(() => true, error => {
                                    if (error.code === 'ENOENT') return false;
                                    throw error
                                });
                                optIn = exists ? await readNativeOptIn({manifestPath, agentId, family}) : null;
                            }
                            catch {
                                await watched.transition(record.recordKey, 'dispatching', 'pending', {deferReason: 'primary-session-opt-in-unreadable', ...pendingGatePatch});
                                continue;
                            }
                            if (optIn) {
                                await watched.transition(record.recordKey, 'dispatching', 'pending', {deferReason: 'primary-session-cutover-pending', ...pendingGatePatch});
                                continue;
                            }
                        }
                    }
                    // the adapters write their lines through the receiver's logger, so each one carries its time
                    const result = await track('dispatch', native ? dispatchPrimary(dispatching, {state, stateDir: state.stateDir, manifestPath}) : dispatch(dispatching, {log: logger, stateDir: state.stateDir, ...(rotationGuard ? {rotationGuard, rotationHolder} : {})}),
                        (dispatching.route?.adapterConfig?.attemptTimeoutMs || 0) + stepBoundsMs.dispatch, record.subscriptionId);

                    outcome = typeof result === 'string' ? result : native ? result?.status : result?.outcome;

                    if (native && result?.recipient && typeof result.recipient === 'object') {
                        expectedRecipient = Object.fromEntries(['seat', 'generation', 'threadId', 'recordKey', 'nonce']
                            .filter(key => typeof result.recipient[key] === 'string')
                            .map(key => [key, result.recipient[key]]));
                    }

                    if (native && ['pending', 'unknown'].includes(outcome)) {
                        const attemptIso   = new Date(clock()).toISOString(),
                              deferReason  = String(result?.reason || 'primary-session-unresolved'),
                              spoolBlocked = SPOOL_CONTENTION_REASONS.includes(deferReason),
                              seat         = dispatching.route.agentIdentity,
                              urgentRecord = isUrgentWakeRecord(dispatching);

                        if (!spoolBlocked) {
                            if (urgentRecord && !urgentBlockerBySeat.has(seat)) {
                                urgentBlockerBySeat.set(seat, record.recordKey);
                            } else if (!urgentRecord && !normalBlockerBySeat.has(seat)) {
                                normalBlockerBySeat.set(seat, record.recordKey);
                            }
                        }

                        const blockedByWake = spoolBlocked
                                  ? (deferReason === 'earlier native wake outstanding'
                                      ? normalBlockerBySeat.get(seat)
                                      : urgentBlockerBySeat.get(seat)) || null
                                  : null,
                              awaitingReceipt = outcome === 'unknown' || deferReason === 'native-recipient:receipt-unproven',
                              waitStage       = awaitingReceipt
                                  ? 'waiting-for-receipt'
                                  : (spoolBlocked ? 'waiting-for-spool' : 'waiting-for-chat-boundary'),
                              namedDependency = result?.dependency || (deferReason === ACTIVE_TURN_UNAVAILABLE_REASON ? ACTIVE_TURN_ADAPTER_DEPENDENCY : null),
                              holdStartedAt   = !awaitingReceipt && !spoolBlocked && typeof result?.holdStartedAt === 'string' && Number.isFinite(Date.parse(result.holdStartedAt))
                                  ? result.holdStartedAt
                                  : null,
                              growthAt        = holdStartedAt && typeof result?.lastTranscriptGrowthAt === 'string' && Number.isFinite(Date.parse(result.lastTranscriptGrowthAt))
                                  ? result.lastTranscriptGrowthAt
                                  : null,
                              stagedAt        = spoolBlocked ? dispatching.hostStagedAt : (dispatching.hostStagedAt || attemptIso);
                        await watched.transition(record.recordKey, 'dispatching', 'pending', {
                            deferReason,
                            nativeStatus          : outcome,
                            ...(stagedAt ? {hostStagedAt: stagedAt} : {}),
                            waitStage,
                            namedDependency       : namedDependency || null,
                            holdStartedAt,
                            lastTranscriptGrowthAt: growthAt,
                            blockedByWake,
                            ...(awaitingReceipt ? {nativeInitiatedAt: dispatching.nativeInitiatedAt || attemptIso} : {}),
                            ...(expectedRecipient ? {expectedRecipient} : {}),
                            ...pendingGatePatch
                        });
                        continue;
                    }

                    if (native && (outcome !== 'delivered' || !hasPrimaryWakeRecipient(result?.recipient, {seat:dispatching.route.agentIdentity, recordKey:dispatching.recordKey}))) {
                        await watched.transition(record.recordKey, 'dispatching', 'pending', {
                            deferReason           : 'primary-session-invalid-outcome',
                            holdStartedAt         : null,
                            lastTranscriptGrowthAt: null,
                            ...pendingGatePatch
                        });
                        continue;
                    }
                    if (native && typeof result?.recipientObservedAt === 'string') {
                        nativeRecipientObservedAt = result.recipientObservedAt
                    }
                    nativeUnacknowledged = native && result?.acknowledged === false;

                    if (result && typeof result === 'object' && result.outcomeReason) {
                        outcomeReason = String(result.outcomeReason);
                    }

                    if (!['delivered', 'skipped', 'failed', 'unknown', 'deferred'].includes(outcome)) {
                        outcomeReason = `invalid-adapter-outcome:${String(outcome)}`;
                        outcome       = 'failed';
                    }

                    // The dialog gate: an adapter that read a pending interactive prompt on
                    // the target seat DEFERS instead of typing the wake into the operator's dialog.
                    // Same park-and-reschedule contract as the context gate above, but bounded —
                    // a dialog is a transient state, so the wake retries on subsequent drains until
                    // either the seat returns to composer state (deliver, envelope identity intact)
                    // or the bound exhausts into an OBSERVABLE failure. A defer that can park
                    // forever is the silent non-delivery failure mode wearing a polite name.
                    // A rotation's bound is its deadline instead (checked at the top of each pass): it
                    // defers for a person at the keyboard, a dialog or a lost activation, and is asked
                    // again within about a second until it types, expires, or loses the front too often.
                    if (outcome === 'deferred') {
                        const deferCount                   = (dispatching.deferCount || 0) + 1,
                              rotation                     = isSessionRotation(dispatching.envelope),
                              frontLost                    = (dispatching.frontLostCount || 0) + (outcomeReason === ROTATION_ACTIVATION_LOST ? 1 : 0),
                              systemEventsUnavailableCount = (dispatching.systemEventsUnavailableCount || 0) + (outcomeReason === SYSTEM_EVENTS_UNAVAILABLE ? 1 : 0);

                        if (!rotation && deferCount > DIALOG_DEFER_BOUND) {
                            await watched.transition(record.recordKey, 'dispatching', 'failed', {
                                outcomeReason     : `dialog-defer-bound-exhausted:${outcomeReason || 'unknown'}`,
                                deferCount,
                                dispatchFinishedAt: new Date().toISOString()
                            });
                            logger.error?.(
                                `[Wake Receiver] dialog gate EXHAUSTED ${record.subscriptionId} after ` +
                                `${deferCount} deferrals (${outcomeReason}); surfacing as failed — ` +
                                'the mailbox stays authoritative'
                            );
                            continue;
                        }

                        // Each lost activation took the front from whatever a person had open, so a window that
                        // cannot keep it fails the rotation rather than being asked until the hold ends.
                        if (rotation && frontLost >= ROTATION_MAX_ACTIVATION_LOSSES) {
                            await watched.transition(record.recordKey, 'dispatching', 'failed', {
                                outcomeReason     : ROTATION_FRONT_LOST,
                                deferCount,
                                frontLostCount    : frontLost,
                                dispatchFinishedAt: new Date(clock()).toISOString()
                            });
                            logger.error?.(
                                `[Wake Receiver] rotation FRONT-LOST ${record.subscriptionId}: the seat's window lost ` +
                                `the front ${frontLost} times before the fresh session; failed without opening one`
                            );
                            continue;
                        }

                        if (rotation && systemEventsUnavailableCount >= ROTATION_MAX_SYSTEM_EVENTS_DEFERS) {
                            await watched.transition(record.recordKey, 'dispatching', 'failed', {
                                outcomeReason               : SYSTEM_EVENTS_UNAVAILABLE,
                                deferCount,
                                frontLostCount              : frontLost,
                                systemEventsUnavailableCount,
                                dispatchFinishedAt          : new Date(clock()).toISOString()
                            });
                            logger.error?.(
                                `[Wake Receiver] rotation SYSTEM-EVENTS-UNAVAILABLE ${record.subscriptionId}: ` +
                                `System Events failed before activation ${systemEventsUnavailableCount} times; ` +
                                'failed without opening a session'
                            );
                            continue;
                        }

                        await watched.transition(record.recordKey, 'dispatching', 'pending', {
                            deferCount,
                            deferredAt : new Date().toISOString(),
                            deferReason: outcomeReason || 'interactive-dialog-pending',
                            ...(rotation ? {
                                seatHolder                  : dispatching.seatHolder ?? null,
                                frontLostCount              : frontLost,
                                systemEventsUnavailableCount
                            } : {}),
                            ...pendingGatePatch
                        });
                        logger.warn?.(rotation
                            ? `[Wake Receiver] rotation DEFERRED ${record.subscriptionId} (${outcomeReason}); ` +
                              `asked again in ${rotationRetryMs} ms until it types or its deadline passes ` +
                              `(defer #${deferCount}, front lost ${frontLost}/${ROTATION_MAX_ACTIVATION_LOSSES})`
                            : outcomeReason === SYSTEM_EVENTS_RECYCLED
                                ? `[Wake Receiver] wake DEFERRED ${record.subscriptionId} (${outcomeReason}); ` +
                                  `System Events was recycled — retrying in ${rotationRetryMs} ms ` +
                                  `(defer #${deferCount}/${DIALOG_DEFER_BOUND})`
                                : `[Wake Receiver] dialog gate DEFERRED ${record.subscriptionId}: a pending ` +
                                  `interactive prompt holds the seat's input path; the wake waits for ` +
                                  `composer state (defer #${deferCount}/${DIALOG_DEFER_BOUND})`
                        );
                        if (rotation || outcomeReason === SYSTEM_EVENTS_RECYCLED) scheduleRotationRetry();
                        continue;
                    }
                } catch (error) {
                    outcomeReason = error?.code || error?.name || 'adapter-error';
                    outcome       = dispatching.route?.harnessTargetMetadata?.adapter === 'primary-session' ? 'pending' : 'failed';
                    logger.error?.(`[Wake Receiver] adapter failed for ${record.subscriptionId}: ${outcomeReason}`);
                }

                const finishedIso = new Date(clock()).toISOString(),
                      isNative    = dispatching.route?.harnessTargetMetadata?.adapter === 'primary-session';
                await watched.transition(record.recordKey, 'dispatching', outcome, {
                    ...(outcomeReason ? {outcomeReason} : {}),
                    ...(expectedRecipient ? {expectedRecipient} : {}),
                    ...(outcome === 'pending' ? pendingGatePatch : {}),
                    holdStartedAt         : null,
                    lastTranscriptGrowthAt: null,
                    ...(outcome === 'delivered' ? {
                        waitStage          : 'delivered',
                        recipientObservedAt: nativeRecipientObservedAt || finishedIso,
                        ...(nativeUnacknowledged ? {acknowledged: false} : {}),
                        ...(isNative ? {hostStagedAt: dispatching.hostStagedAt || finishedIso, namedDependency: null, blockedByWake: null} : {})
                    } : {}),
                    dispatchFinishedAt: finishedIso
                });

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
    const prune = () => withStateMutex(() => track('prune', state.pruneRecords()))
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

        const needsPrimaryFence = route.harnessTargetMetadata?.adapter === 'primary-session' ||
            candidates.some(record => record.route?.harnessTargetMetadata?.adapter === 'primary-session');

        const applyTransitions = async protectedKeys => {
            let skippedCount = 0;

            for (const candidate of candidates) {
                if (protectedKeys?.has(candidate.recordKey)) continue;

                const finishedIso = new Date(clock()).toISOString();
                const updated     = await watched.transition(candidate.recordKey, 'pending', 'skipped', {
                    outcomeReason         : SOURCE_EVENTS_HANDLED_REASON,
                    holdStartedAt         : null,
                    lastTranscriptGrowthAt: null,
                    dispatchFinishedAt    : finishedIso
                });

                if (updated) skippedCount++
            }

            return skippedCount
        };

        if (!needsPrimaryFence) {
            return applyTransitions(null)
        }

        const seat = route.agentIdentity;
        if (!/^@[a-z0-9][a-z0-9-]*$/.test(seat || '')) return 0;

        const statePath = path.join(state.stateDir, 'primary-sessions', `${seat.slice(1)}.json`);
        await fs.mkdir(path.dirname(statePath), {recursive: true, mode: 0o700});

        return withOutboxLock(statePath, async () => {
            const protectedKeys = await readProtectedPrimaryRecordKeys(statePath);
            if (protectedKeys === null) return 0;

            return applyTransitions(protectedKeys)
        })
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

            if (request.url === '/wake/settle') {
                if (envelope?.eventId !== eventId ||
                    envelope?.subscriptionId !== subscriptionId ||
                    envelope?.agentIdentity !== route.agentIdentity ||
                    envelope?.eventType !== WAKE_SETTLE_EVENT_TYPE ||
                    routeAdmits(route) !== WAKE_DIGEST_EVENT_TYPE ||
                    envelope?.schemaVersion !== '1.0' ||
                    schemaVersion !== envelope.schemaVersion ||
                    !Array.isArray(envelope?.payload?.settledSourceEventIds)
                ) {
                    return writeJson(response, 409, {error: 'signed-route-mismatch'});
                }

                const settledSet   = new Set(envelope.payload.settledSourceEventIds.filter(isSettleableSourceEventId));
                const skippedCount = await settleSubscriptionRecords({subscriptionId, route, settledSet});

                writeJson(response, 200, {status: 'settled', skippedCount});
                if (skippedCount > 0) void drain();
                return;
            }

            if (envelope?.eventId !== eventId ||
                envelope?.subscriptionId !== subscriptionId ||
                envelope?.agentIdentity !== route.agentIdentity ||
                envelope?.eventType !== routeAdmits(route) ||
                envelope?.schemaVersion !== '1.0' ||
                schemaVersion !== envelope.schemaVersion
            ) {
                return writeJson(response, 409, {error: 'signed-route-mismatch'});
            }
            // A rotation's identity is its receipt. Records are keyed by event id, so an id chosen
            // apart from the receipt would let one handover open two sessions.
            if (isSessionRotation(envelope) && !hasReceiptIdentity(envelope)) {
                return writeJson(response, 409, {error: 'rotation-receipt-mismatch'});
            }

            const sourceEventIds = Array.isArray(envelope?.payload?.sourceEventIds)
                ? envelope.payload.sourceEventIds
                : [];
            const publicRoute = {
                agentIdentity        : route.agentIdentity,
                harnessTargetMetadata: route.harnessTargetMetadata,
                adapterConfig        : route.adapterConfig
            };
            const acceptNowMs = clock();
            const accepted    = await watched.accept({
                subscriptionId,
                eventId,
                sourceEventIds,
                envelope,
                route     : publicRoute,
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
        clearTimeout(rotationRetry)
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
    const boot     = await loadManifestWithRevision(manifestPath);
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
            const {manifest: next, revision} = await loadManifestWithRevision(manifestPath),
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

    const reconcileTimer = setInterval(() => { void reloadIfChanged() }, reconcileIntervalMs);

    reconcileTimer.unref?.();

    // The context gate's flush clock — see DRAIN_RETRY_INTERVAL_MS.
    const drainTimer = setInterval(() => { void drain() }, drainIntervalMs);

    drainTimer.unref?.();

    const pruneTimer = setInterval(() => { void prune() }, pruneIntervalMs);

    pruneTimer.unref?.();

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
        clearInterval(reconcileTimer);
        clearInterval(drainTimer);
        clearInterval(pruneTimer);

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
async function loadManifestWithRevision(manifestPath, attempts = MANIFEST_READ_ATTEMPTS) {
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
        const revision = await readManifestRevision(manifestPath),
              manifest = await loadWakeReceiverManifest(manifestPath),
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
