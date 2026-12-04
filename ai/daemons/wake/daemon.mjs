/**
 * @summary Wake daemon for Neo.mjs wake-event delivery.
 *
 * Polls SQLite GraphLog for new wake-relevant entries, coalesces matching
 * events per active WAKE_SUBSCRIPTION, and delivers digests through the
 * configured harness adapter. Designed to run as a long-lived background
 * process with one instance per `.neo-ai-data/wake-daemon/` directory,
 * enforced by the daemon PID lock.
 *
 * Scheduled Agent OS maintenance triggers belong to `ai/daemons/orchestrator/daemon.mjs`
 * so this daemon stays focused on wake delivery only.
 *
 * **Diagnostic log persistence:**
 * All informational and error lines are written to both stdout for live
 * terminal observability and `.neo-ai-data/wake-daemon/wake-daemon.log` for
 * post-hoc wake-failure investigation.
 *
 * **Rotation:** Daily rotation via `.YYYY-MM-DD` suffix on the previous day's
 * file; archive files older than `LOG_RETENTION_DAYS` are pruned at startup.
 *
 * **Line format:** `[ISO-timestamp] [PID:NNN] [LEVEL] message` — greppable
 * post-hoc, per-line correlation with daemon process and event chronology.
 *
 */
// Neo namespace bootstrap (entry-point invariant): `Neo` + `core/_export` populate
// `globalThis.Neo` so any consumed class file relying on `Neo.setupClass()` works
// at module-load. `InstanceManager` binds `Neo.find` / `Neo.findFirst` / `Neo.get`
// aliases + sets `Base.instanceManagerAvailable=true` + consumes pre-singleton
// `Neo.idMap`. All 3 MUST run before consumed class imports.
import Neo                                       from 'neo.mjs/src/Neo.mjs';
import * as core                                 from 'neo.mjs/src/core/_export.mjs';
import InstanceManager                           from 'neo.mjs/src/manager/Instance.mjs';
import AiConfig                                  from '../../config.mjs';
import {writeFileAtomicSync}                     from '../../services/shared/atomicFileWrite.mjs';
import memoryCoreConfig                          from '../../mcp/server/memory-core/config.mjs';
import {assertConfigFresh}                       from '../../scripts/setup/initServerConfigs.mjs';
import {buildWakeDigest, getHighestWakePriority} from './wakeDigestBuilder.mjs';
import {DAEMON_EXIT_CRASH, DAEMON_EXIT_OK}       from '../shared/daemonExit.mjs';
import nodeCrypto                                from 'node:crypto';

import fs                             from 'fs-extra';
import path                           from 'path';
import {fileURLToPath}                from 'url';
import {isEntryModule}                from '../../services/shared/isEntryModule.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
import {
    initializeDatabase,
    getLastSyncId,
    writeLastSyncId,
    getActiveShapeCSubscriptions,
    getGraphLogEntries,
    getNodesData,
    getEdgesData,
    getDbNode,
    getActiveHarnessPresence,
    isHarnessPresenceFresh
} from './queries.mjs';
import {normalizeAgentIdentityNodeId}                    from '../../graph/normalizeAgentIdentityNodeId.mjs';
import {participationByIdentity, readAgentIdentityNodes} from '../../graph/agentIdentityParticipation.mjs';
import {readProcessCommand}                              from './instanceResolver.mjs';
import {
    HEARTBEAT_PULSE_ENTITY_TYPE,
    match,
    TASK_STATE_CHANGED_ENTITY_TYPE
} from '../../services/memory-core/heartbeatPulseEvaluator.mjs';
import {
    computeFlushDelayMs,
    computeFlushHoldMs,
    partitionMessageWakesByFreshness,
    resolveCoalesceWindowMs
} from '../../services/memory-core/wakeCoalescePolicy.mjs';
import {
    HEAVY_DELTA_SETTLE_MS,
    isHeavyDeltaPoll,
    shouldDeferFlush
} from './flushDeferPolicy.mjs';
import {dispatchLocalWake} from './localWakeAdapters.mjs';
import {
    claimUnwokenMessages,
    clampWatermark,
    filterEventsByWatermark,
    maxLogId
} from './wokenWatermark.mjs';
import {wakeTargetPermission} from './wakeTargetEligibility.mjs';

// Config-derived paths + PID_FILE (below) are declared here but ASSIGNED in initConfigDerivedState()
// (called from the guarded main(), never at module-load): a stale memory-core overlay would otherwise
// crash these derefs with a cryptic `undefined` at import, before assertConfigFresh can report it.
let DB_PATH;
let DAEMON_DATA_DIR;
let STATE_FILE;
let LOG_FILE;
let WOKEN_WATERMARK_FILE;
let DELIVERY_FAILURE_STATE_FILE;
let   terminalDeliveryFailures           = {};
let   terminalDeliveryFailuresNeedRepair = false;
const LOG_RETENTION_DAYS                 = 30;
const CODEX_TURN_START_PROOF_TIMEOUT_MS  = Number(process.env.WAKE_CODEX_TURN_START_PROOF_TIMEOUT_MS) || 45000;
const CODEX_TURN_START_PROOF_POLL_MS     = Number(process.env.WAKE_CODEX_TURN_START_PROOF_POLL_MS) || 1000;
const CODEX_WAKE_SUBMIT_NONCE_PREFIX     = 'NEO_WAKE_SUBMIT_NONCE:';
const WOKEN_MESSAGE_IDS_STATE_KEY        = '__messageIdsByIdentity';

/**
 * @summary Loads durable GraphLog watermarks plus stable per-identity message wake claims.
 *
 * Legacy files contain only top-level `subscriptionId: logId` pairs. The reserved
 * `__messageIdsByIdentity` key extends that shape without invalidating older daemon readers: they
 * preserve the unknown object while continuing to consume the numeric subscription keys.
 *
 * @returns {{watermarks: Object<String, Number>, messageIdsByIdentity: Map<String, Set<String>>}}
 */
function loadWokenState() {
    try {
        if (fs.existsSync(WOKEN_WATERMARK_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(WOKEN_WATERMARK_FILE, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const rawHistory = parsed[WOKEN_MESSAGE_IDS_STATE_KEY];
                delete parsed[WOKEN_MESSAGE_IDS_STATE_KEY];

                const messageIdsByIdentity = new Map();
                if (rawHistory && typeof rawHistory === 'object' && !Array.isArray(rawHistory)) {
                    for (const [identity, messageIds] of Object.entries(rawHistory)) {
                        if (Array.isArray(messageIds)) {
                            messageIdsByIdentity.set(identity, new Set(messageIds.filter(Boolean)));
                        }
                    }
                }

                return {watermarks: parsed, messageIdsByIdentity};
            }
        }
    } catch (e) {
        // Corrupt state is non-fatal: worst case is one cycle of already-woken backlog being
        // re-counted, self-healing as the state re-persists. Daemon liveness never gates on it.
    }
    return {watermarks: {}, messageIdsByIdentity: new Map()};
}

/**
 * @summary Drops message wake claims whose mailbox record is now read.
 *
 * Message claims need to survive only while the stable message remains unread. Pruning on every
 * state write keeps the durable file proportional to the unread already-woken set while preserving
 * replay protection across daemon restarts.
 *
 * @returns {void}
 */
function pruneReadWokenMessageIds() {
    if (!db) return;

    for (const [identity, messageIds] of wokenMessageIdsByIdentity) {
        for (const messageId of messageIds) {
            if (isMessageReadFor(db, messageId, identity)) messageIds.delete(messageId);
        }
        if (messageIds.size === 0) wokenMessageIdsByIdentity.delete(identity);
    }
}

/**
 * @summary Best-effort persist of GraphLog watermarks plus per-identity message wake claims.
 * @returns {void}
 */
function persistWokenState() {
    try {
        pruneReadWokenMessageIds();

        const messageIdsByIdentity = Object.fromEntries(
            [...wokenMessageIdsByIdentity]
                .filter(([, messageIds]) => messageIds.size > 0)
                .map(([identity, messageIds]) => [identity, [...messageIds].sort()])
        );
        const state = {
            ...wokenWatermark,
            ...(Object.keys(messageIdsByIdentity).length > 0
                ? {[WOKEN_MESSAGE_IDS_STATE_KEY]: messageIdsByIdentity}
                : {})
        };

        fs.writeFileSync(WOKEN_WATERMARK_FILE, JSON.stringify(state), 'utf8');
    } catch (e) {
        // best-effort; the in-memory watermark + stable-id history still dedup this process
    }
}

/**
 * Per-subscription already-woken high-water-mark: `subId → highest GraphLog logId the recipient
 * has already been woken for`. A digest counts/prioritizes only events ABOVE this mark, so a
 * re-queued already-woken backlog (heavy-delta re-include / cursor reset) contributes zero to the
 * count and cannot spoof a HIGH digest from a stale message. Durable across restart; composes
 * with — does not replace — the `readAt` reconcile + the heavy-delta defer.
 * @type {Object<String, Number>}
 */
let wokenWatermark = {};  // loaded from disk in initConfigDerivedState() (after WOKEN_WATERMARK_FILE is assigned)

/**
 * Stable per-identity application-level dedup: `agentIdentity → Set<MESSAGE id>`.
 *
 * Unlike GraphLog `logId`, a MESSAGE id survives projection replay. Claims are recorded before the
 * first adapter await so overlapping subscription routes cannot race into two physical prompts.
 * Read messages are pruned when state persists; unread claims remain durable across daemon restart.
 * @type {Map<String, Set<String>>}
 */
let wokenMessageIdsByIdentity = new Map();

/**
 * Rotates `wake-daemon.log` if its mtime falls on a calendar day different from today's.
 * Renames the previous-day file to `wake-daemon.log.YYYY-MM-DD` so the active file always
 * holds the current day's lines. Best-effort: failures surface to stderr and the
 * daemon continues (log integrity is not allowed to gate daemon liveness).
 * @protected
 */
function rotateLogIfNewDay() {
    if (!fs.existsSync(LOG_FILE)) return;
    try {
        const stats    = fs.statSync(LOG_FILE);
        const fileDay  = stats.mtime.toISOString().split('T')[0];
        const todayDay = new Date().toISOString().split('T')[0];
        if (fileDay !== todayDay) {
            const archivePath = `${LOG_FILE}.${fileDay}`;
            fs.renameSync(LOG_FILE, archivePath);
        }
    } catch (e) {
        // Log rotation failure is non-fatal; surface to stderr only
        process.stderr.write(`[Wake Daemon] Log rotation failed: ${e.message}\n`);
    }
}

/**
 * Prunes archived log files (`wake-daemon.log.*`) older than `LOG_RETENTION_DAYS` from
 * `DAEMON_DATA_DIR`. Runs once at daemon startup. Best-effort: per-file unlink
 * failures are silently swallowed (best to lose a stale archive than gate startup).
 * @protected
 */
function pruneOldLogs() {
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    try {
        const entries = fs.readdirSync(DAEMON_DATA_DIR);
        for (const entry of entries) {
            // Match `wake-daemon.log.YYYY-MM-DD` archive files only — leave `wake-daemon.log` alone
            if (!entry.startsWith('wake-daemon.log.') || entry === 'wake-daemon.log') continue;
            const fullPath = path.join(DAEMON_DATA_DIR, entry);
            try {
                const stats = fs.statSync(fullPath);
                if (stats.mtime.getTime() < cutoff) {
                    fs.unlinkSync(fullPath);
                }
            } catch (e) {
                // Per-entry failure is non-fatal
            }
        }
    } catch (e) {
        // Directory listing failure is non-fatal
    }
}

/**
 * Persistent + console log writer. Writes a single line to BOTH stdout (live
 * terminal observability) AND the persistent `wake-daemon.log` file (post-hoc audit
 * trail). Format: `[ISO-timestamp] [PID:NNN] [LEVEL] message`. Daily rotation
 * is checked on every call.
 *
 * Failures on file-write are silently swallowed — daemon liveness MUST NOT
 * depend on log integrity. Failures on console-write propagate naturally.
 *
 * @param {String} level   One of 'INFO' | 'ERROR' (used to dispatch console.log vs console.error and to embed in the line prefix).
 * @param {String} message The message body. Should NOT include a trailing newline — `writeLog` appends one.
 * @protected
 */
function writeLog(level, message) {
    rotateLogIfNewDay();
    const timestamp = new Date().toISOString();
    const line      = `[${timestamp}] [PID:${process.pid}] [${level}] ${message}`;

    // File write — best-effort, never throws
    try {
        fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
    } catch (e) {
        // Best-effort; daemon must stay alive even if file-write fails
    }

    // Console write — preserves live terminal observability
    if (level === 'ERROR') {
        console.error(line);
    } else {
        console.log(line);
    }
}

/**
 * @summary Load the daemon-owned terminal delivery-failure receipts. A malformed file is left in
 * place so the independent Fleet observer can report the source as unreadable; the daemon starts
 * with an empty in-memory set and repairs it on the next authoritative write.
 * @returns {Object<String,Object>}
 * @private
 */
function loadTerminalDeliveryFailures() {
    terminalDeliveryFailuresNeedRepair = false;
    if (!fs.existsSync(DELIVERY_FAILURE_STATE_FILE)) return {};

    try {
        const parsed = JSON.parse(fs.readFileSync(DELIVERY_FAILURE_STATE_FILE, 'utf8'));

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new TypeError('root must be an object');
        }

        for (const [subscriptionId, receipt] of Object.entries(parsed)) {
            if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
                receipt.subscriptionId !== subscriptionId ||
                typeof receipt.agentIdentity !== 'string' || receipt.agentIdentity.length === 0 ||
                typeof receipt.errorClass !== 'string' || !/^[a-z0-9-]{1,80}$/.test(receipt.errorClass) ||
                typeof receipt.failedAt !== 'string' || Number.isNaN(Date.parse(receipt.failedAt))
            ) {
                throw new TypeError(`invalid receipt '${subscriptionId}'`);
            }
        }

        return parsed;
    } catch (error) {
        terminalDeliveryFailuresNeedRepair = true;
        writeLog('ERROR', `[Wake Daemon] Terminal delivery-failure receipt file is malformed; preserving it for operator diagnosis (${error.message}).`);
        return {};
    }
}

/**
 * @summary Persist terminal delivery-failure receipts atomically with owner-only permissions.
 * Receipt rows contain only seat identity, subscription id, bounded error class, and timestamp —
 * never adapter errors, coordinates, envelope paths, digests, or credentials.
 * @returns {void}
 * @private
 */
function persistTerminalDeliveryFailures() {
    try {
        // The former scratch was `${file}.${pid}.tmp` — unique per process but not per call, and the
        // explicit chmod after write existed because the mode was applied to a file the umask had
        // already touched. The primitive creates at 0o600 with `wx` and cleans up its own scratch.
        writeFileAtomicSync(DELIVERY_FAILURE_STATE_FILE, JSON.stringify(terminalDeliveryFailures, null, 2) + '\n');
        terminalDeliveryFailuresNeedRepair = false;
    } catch (error) {
        writeLog('ERROR', `[Wake Daemon] Could not persist terminal delivery-failure receipts (${error.message}).`);
    }
}

/**
 * @summary Record one retry-cap exhaustion on the independent operator-health surface.
 * @param {Object} subscription WAKE_SUBSCRIPTION node.
 * @param {String} identity Recipient seat identity.
 * @param {String} errorClass Bounded non-secret failure classification.
 * @returns {void}
 * @private
 */
function recordTerminalDeliveryFailure(subscription, identity, errorClass) {
    const subscriptionId = subscription.id;

    terminalDeliveryFailures[subscriptionId] = {
        agentIdentity: subscription.properties?.agentIdentity || identity,
        subscriptionId,
        errorClass   : String(errorClass || 'delivery-failed').slice(0, 80),
        failedAt     : new Date().toISOString()
    };
    persistTerminalDeliveryFailures();
}

/**
 * @summary Clear a terminal receipt after a confirmed delivery on the same subscription.
 * @param {String} subscriptionId
 * @returns {void}
 * @private
 */
function clearTerminalDeliveryFailure(subscriptionId) {
    if (!Object.hasOwn(terminalDeliveryFailures, subscriptionId)) {
        if (terminalDeliveryFailuresNeedRepair) persistTerminalDeliveryFailures();
        return;
    }

    delete terminalDeliveryFailures[subscriptionId];
    persistTerminalDeliveryFailures();
}

/**
 * @summary Remove receipts whose exact subscriptions are no longer active, preventing a retired
 * route from suppressing a later subscription for the same seat identity.
 * @param {Object[]} subscriptions Current active WAKE_SUBSCRIPTION rows.
 * @returns {void}
 * @private
 */
function pruneTerminalDeliveryFailures(subscriptions) {
    const activeIds = new Set(subscriptions.map(subscription => subscription.id));
    let   changed   = false;

    for (const subscriptionId of Object.keys(terminalDeliveryFailures)) {
        if (!activeIds.has(subscriptionId)) {
            delete terminalDeliveryFailures[subscriptionId];
            changed = true;
        }
    }

    if (changed) persistTerminalDeliveryFailures();
}

let PID_FILE;  // assigned in initConfigDerivedState() (← DAEMON_DATA_DIR); the one-shot log prune runs there too
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function enforceSingleton() {
    if (fs.existsSync(PID_FILE)) {
        try {
            const oldPid = parseInt(fs.readFileSync(PID_FILE, 'utf8'), 10);
            if (!isNaN(oldPid) && oldPid > 0 && oldPid !== process.pid) {
                let isAlive = false;
                try {
                    process.kill(oldPid, 0);
                    isAlive = true;
                } catch (e) {
                    // Process is not alive
                }

                if (isAlive) {
                    const cmd = await readProcessCommand(oldPid);
                    if (cmd !== null) {
                        if (cmd.includes('daemons/wake/daemon.mjs')) {
                            writeLog('INFO', `[Wake Daemon] Found existing instance (PID: ${oldPid}). Sending SIGTERM...`);
                            process.kill(oldPid, 'SIGTERM');
                        } else {
                            writeLog('INFO', `[Wake Daemon] Stale PID file found. PID ${oldPid} used by a different process. Proceeding.`);
                            isAlive = false;
                        }
                    } else {
                        writeLog('INFO', `[Wake Daemon] Could not verify process name. Sending SIGTERM to PID ${oldPid} to be safe...`);
                        process.kill(oldPid, 'SIGTERM');
                    }
                }

                if (isAlive) {
                    // Wait up to 3s for graceful exit
                    let alive = true;
                    for (let i = 0; i < 30; i++) {
                        await wait(100);
                        try {
                            process.kill(oldPid, 0);
                        } catch (e) {
                            alive = false;
                            break;
                        }
                    }
                    if (alive) {
                        writeLog('INFO', `[Wake Daemon] PID ${oldPid} did not exit after 3s. Escalating to SIGKILL...`);
                        try {
                            process.kill(oldPid, 'SIGKILL');
                        } catch (e) {}
                    }
                }

                try {
                    fs.unlinkSync(PID_FILE);
                } catch (e) {}
            }
        } catch (e) {
            writeLog('ERROR', `[Wake Daemon] Failed to check existing PID file: ${e.message || e}`);
        }
    }

    // Write new PID using atomic wx claim
    try {
        fs.writeFileSync(PID_FILE, process.pid.toString(), { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
        if (e.code === 'EEXIST') {
            writeLog('ERROR', `[Wake Daemon] Failed to claim PID file (EEXIST). Another instance started simultaneously. Exiting.`);
            process.exit(1);
        } else {
            throw e;
        }
    }

    // Cleanup on exit. `releasePidFile` is separated from `cleanup` deliberately: an `exit` listener
    // must RELEASE without exiting, because `cleanup` now takes an exit code. See the measured
    // bare-retains / explicit-overrides asymmetry in `../shared/daemonExit.mjs`.
    let   cleanedUp      = false;
    const releasePidFile = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        try {
            if (fs.existsSync(PID_FILE)) {
                const currentPid = parseInt(fs.readFileSync(PID_FILE, 'utf8'), 10);
                if (currentPid === process.pid) {
                    fs.unlinkSync(PID_FILE);
                }
            }
        } catch (e) {}
    };
    const cleanup = (exitCode = DAEMON_EXIT_OK) => {
        releasePidFile();
        process.exit(exitCode);
    };

    // Each registration passes its code EXPLICITLY. `process.on('SIGINT', cleanup)` would invoke the
    // listener with the SIGNAL NAME, handing `'SIGINT'` to `process.exit`.
    process.on('SIGINT',  () => cleanup(DAEMON_EXIT_OK));
    process.on('SIGTERM', () => cleanup(DAEMON_EXIT_OK));
    process.on('exit', releasePidFile);
    process.on('uncaughtException', (err) => {
        writeLog('ERROR', `[Wake Daemon] Uncaught exception: ${err && err.stack ? err.stack : err}`);
        cleanup(DAEMON_EXIT_CRASH);
    });
}

let db;
let lastSyncId;
// The identity nodes' participation, read at the start of each poll cycle; `null` until a read answers
let participation = null;

// In-memory queues for coalescing
// Structure: { [subscriptionId]: { timer: Timeout, queue: [events], subscription: {...}, firstQueuedAt: ms } }
const coalesceState = {};

// Epoch ms of the last CONFIRMED delivery per subscription — the post-flush refractory anchor
// (see ../../services/memory-core/wakeCoalescePolicy.mjs). Armed exclusively on a 'delivered' adapter outcome (direct or
// retry) — a skip or failure never holds the next digest at distance. Runtime-only by design:
// the refractory is an anti-chatter guard, so a daemon restart resetting it is harmless.
const lastFlushAtBySub = {};

// Subscriptions with an adapter attempt currently unresolved (direct flush or retry) — the
// atomic delivery owner: while a sub is in flight, a firing flush timer defers and its queue
// keeps absorbing arrivals, so a second digest can never dispatch behind an unresolved first
// one and the refractory always reads a settled lastFlushAtBySub.
const deliveryInFlight = new Set();

// Epoch ms of the most recent poll that observed a heavy GraphLog / data-sync delta. flushSubscription
// defers while within the settle window of this, so digests are computed against committed read-state
// (see ./flushDeferPolicy.mjs for the failure mode + policy).
let lastHeavyPollAt = 0;

/**
 * Main polling loop
 */
async function pollLoop() {
    try {
        // A read that throws aborts the cycle before the cursor moves and leaves participation unread, so queued
        // flushes and retries wait for the next read instead of delivering or dropping
        participation = null;
        participation = participationByIdentity(readAgentIdentityNodes(db));

        // Fetch deltas
        const logs = getGraphLogEntries(db, lastSyncId);

        // A heavy GraphLog / data-sync delta commits in batches; mid-sync the per-message read-state
        // lookup transiently under-reports readAt, leaking already-read backlog into the digest. Flag it
        // so flushSubscription defers until the delta settles + read-state is committed.
        if (isHeavyDeltaPoll(logs.length)) {
            const wasSettled = (Date.now() - lastHeavyPollAt) >= HEAVY_DELTA_SETTLE_MS;
            lastHeavyPollAt  = Date.now();
            if (wasSettled) {
                writeLog('INFO', `[Wake Daemon] Heavy GraphLog delta in flight (${logs.length} entries); deferring digest flushes until read-state settles.`);
            }
        }

        if (logs.length > 0) {
            const invalidNodes    = new Set();
            const invalidEdges    = new Set();
            const batchBaseSyncId = lastSyncId;
            let   maxId           = lastSyncId;

            for (const trace of logs) {
                maxId = Math.max(maxId, trace.log_id);
                if (trace.entity_type === 'nodes') invalidNodes.add(trace.entity_id);
                else if (trace.entity_type === 'edges') invalidEdges.add(trace.entity_id);
            }

            const subscriptions = getActiveShapeCSubscriptions(db);
            pruneTerminalDeliveryFailures(subscriptions);

            if (subscriptions.length > 0) {
                // Fetch the actual node/edge data to evaluate filters
                const nodesData = getNodesData(db, invalidNodes);
                const edgesData = getEdgesData(db, invalidEdges);

                const nodesMap = new Map(nodesData.map(r => [r.id, JSON.parse(r.data)]));
                const edgesMap = new Map(edgesData.map(r => [r.id, JSON.parse(r.data)]));

                for (const trace of logs) {
                    const entity = trace.entity_type === 'nodes' ? nodesMap.get(trace.entity_id)
                        : trace.entity_type === 'edges' ? edgesMap.get(trace.entity_id)
                        : trace.entity_type === HEARTBEAT_PULSE_ENTITY_TYPE ? {id: trace.entity_id, type: 'HEARTBEAT_PULSE'}
                        : trace.entity_type === TASK_STATE_CHANGED_ENTITY_TYPE ? {id: trace.entity_id, type: 'TASK_STATE_CHANGED'}
                        : null;
                    if (!entity) continue; // entity might have been deleted, skipping for wake events unless it's a deletion trigger, but currently we focus on creation/updates

                    for (const sub of subscriptions) {
                        const eventPayload = evaluateSubscription(sub, trace, entity, nodesMap, edgesMap);
                        if (eventPayload) {
                            queueEvent(sub, eventPayload, batchBaseSyncId, maxId);
                        }
                    }
                }
            }

            lastSyncId = maxId;
            writeLastSyncId(STATE_FILE, lastSyncId);
        }

        // Re-attempt any wake deliveries that previously failed (live-target dispatch threw). Runs
        // every poll regardless of new GraphLog activity, independent of the lastSyncId cursor.
        await attemptDeliveryRetries();

    } catch (err) {
        writeLog('ERROR', `[Wake Daemon] Error in poll loop: ${err && err.stack ? err.stack : err}`);
    }

    setTimeout(pollLoop, AiConfig.orchestrator.wakeDispatch.pollIntervalMs);
}

/**
 * Evaluates a GraphLog entry against a WAKE_SUBSCRIPTION trigger + filters by delegating to the
 * shared, GraphService-free `match()` evaluator — the single source of truth also consumed by
 * `WakeSubscriptionService`, so the two call-sites cannot drift. This daemon owns only its GraphLog
 * delta data source (the `entityData` accessor bag) and its flat coalescing payload shape; all
 * trigger semantics live in `match()`: unread-gating + `DELIVERED_TO` receipt-dedup for
 * `SENT_TO_ME`, the `CAN_*` permission edges (the former `HAS_PERMISSION` branch was dead — those
 * edges are created nowhere), and task `from`-OR-authoritative-`assignee` targeting. Task matches
 * retain their source-owned event id and immutable transition snapshot; generic node rewrites are
 * cache invalidation only and cannot classify themselves as transitions.
 */
function evaluateSubscription(sub, trace, entity, nodesMap, edgesMap) {
    if (wakeTargetPermission(sub.properties?.agentIdentity, participation) !== 'eligible') return null;

    const result = match(sub.properties || {}, {
        entity,
        getNode            : id    => nodesMap.get(id) ?? getDbNode(db, id),
        hasDeliveryReceipts: msgId => daemonHasDeliveryReceipts(msgId, edgesMap)
    }, trace);

    if (!result) return null;

    // heartbeat_pulse delivers through every adapter (incl. interactive osascript/tmux): emission is
    // already idle-gated upstream (WakeDecisionService.decideWake — Wake = active AND idle AND ready),
    // so the delivery layer trusts that gate rather than re-suppressing by adapter, which had dropped
    // every interactive heartbeat while only non-interactive (codex-app-server) adapters kept theirs.

    // Map the shared evaluator's {type, payload, logId} onto the daemon's flat coalescing payload.
    const {payload, logId} = result;
    switch (result.type) {
        case 'sent_to_me':
            return {
                type     : 'message',
                messageId: payload.messageId,
                from     : payload.from,
                subject  : payload.subject,
                priority : payload.priority,
                sentAt   : payload.sentAt,
                logId
            };
        case 'task_state_changed':
            return {
                type               : 'task',
                sourceEventId      : result.sourceEventId,
                taskId             : payload.taskId,
                previousState      : payload.previousState,
                newState           : payload.newState,
                originator         : payload.originator,
                assignee           : payload.assignee,
                assignmentAuthority: payload.assignmentAuthority,
                lastModifiedAt     : payload.lastModifiedAt,
                logId
            };
        case 'permission_granted':
            return {type: 'permission', scope: payload.scope, grantedBy: payload.grantedBy, logId};
        case 'heartbeat_pulse':
            return {type: 'heartbeat', targetIdentity: payload.targetIdentity, pulseId: payload.pulseId, summary: decodeHeartbeatPulseSummary(payload.pulseId), logId};
        default:
            return null;
    }
}

/**
 * Heartbeat-pulse summary sources that encode structured content in the pulse id as
 * `<source>.<base64url-JSON>`. A plain uuid pulse (no '.') carries no summary.
 * @type {String[]}
 */
const HEARTBEAT_PULSE_SUMMARY_SOURCES = ['github-notification', 'idle-out-nudge'];

/**
 * @summary Decodes optional structured content embedded in a heartbeat-pulse id, for any known
 * summary source. Id format: `<source>.<base64url-JSON>` (e.g. `github-notification` or
 * `idle-out-nudge`); the decoded payload's `source` must match the id prefix (format/tamper guard).
 * @param {String} pulseId
 * @returns {Object|null}
 */
function decodeHeartbeatPulseSummary(pulseId = '') {
    const separator = pulseId.indexOf('.');
    if (separator <= 0) return null;

    const source = pulseId.slice(0, separator);
    if (!HEARTBEAT_PULSE_SUMMARY_SOURCES.includes(source)) return null;

    try {
        const parsed = JSON.parse(Buffer.from(pulseId.slice(separator + 1), 'base64url').toString('utf8'));
        return parsed?.source === source ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Does a MESSAGE carry any `DELIVERED_TO` receipt edges? Drives the shared evaluator's
 * `SENT_TO -> AGENT:*` receipt-dedup gate (receipt-backed broadcasts wake via `DELIVERED_TO`
 * instead). Checks the in-delta edges first, then falls back to the persisted graph.
 * @param {String} messageId MESSAGE node id.
 * @param {Map}    edgesMap  GraphLog delta edges keyed by id.
 * @returns {Boolean}
 */
function daemonHasDeliveryReceipts(messageId, edgesMap) {
    for (const edge of edgesMap.values()) {
        if (edge.source === messageId && edge.type === 'DELIVERED_TO') return true;
    }
    const stmt = db.prepare("SELECT 1 FROM Edges WHERE source = ? AND type = 'DELIVERED_TO' LIMIT 1");
    return !!stmt.get(messageId);
}

/**
 * Queues an event for coalescing.
 * Applies tuple-based deduplication (type + identity-tuple) to prevent duplicate
 * wake event triggers within a single coalescing window.
 * @param {Object} subscription          The target subscription node.
 * @param {Object} eventPayload          The wake event to queue.
 * @param {Number} watermarkResetCeiling Highest trusted GraphLog id before this batch.
 * @param {Number} watermarkGraphTip     Highest trusted GraphLog id observed in this batch.
 */
function queueEvent(subscription, eventPayload, watermarkResetCeiling = 0, watermarkGraphTip = watermarkResetCeiling) {
    const subId = subscription.id;
    if (!coalesceState[subId]) {
        coalesceState[subId] = {
            subscription,
            firstQueuedAt: Date.now(),
            queue        : [],
            timer        : null,
            watermarkGraphTip,
            watermarkResetCeiling
        };
    } else {
        coalesceState[subId].watermarkGraphTip = Math.min(
            coalesceState[subId].watermarkGraphTip ?? watermarkGraphTip,
            watermarkGraphTip
        );
        coalesceState[subId].watermarkResetCeiling = Math.min(
            coalesceState[subId].watermarkResetCeiling ?? watermarkResetCeiling,
            watermarkResetCeiling
        );
    }

    // Deduplicate within the coalescing window. Task identity is the durable source event id;
    // clocks and current node state are payload, not an identity reconstruction mechanism.
    const isDuplicate = coalesceState[subId].queue.some(existing => {
        if (existing.type !== eventPayload.type) return false;

        if (eventPayload.type === 'message') {
            return existing.messageId === eventPayload.messageId;
        } else if (eventPayload.type === 'task') {
            return existing.sourceEventId === eventPayload.sourceEventId;
        } else if (eventPayload.type === 'permission') {
            return existing.scope === eventPayload.scope && existing.grantedBy === eventPayload.grantedBy;
        } else if (eventPayload.type === 'heartbeat') {
            return existing.pulseId === eventPayload.pulseId;
        }
        return false;
    });

    if (!isDuplicate) {
        coalesceState[subId].queue.push(eventPayload);
    }

    // ROLLING re-arm on EVERY queued event (not only the first): a trailing arrival extends the
    // quiet window and joins THIS digest instead of arming the next wake — the fixed-window
    // wake-per-message cadence at inter-turn message spacing was the dominant token waste.
    // The hard cap measured from firstQueuedAt bounds total latency, and a recent
    // delivered flush raises the delay to the post-flush refractory boundary (anti-chatter).
    // All three decisions are pure policy in ../../services/memory-core/wakeCoalescePolicy.mjs; the window default is the
    // AiConfig leaf (per-subscription override unchanged; 0 = explicit immediate dispatch,
    // exempt from refractory and cap by contract).
    const windowMs = resolveCoalesceWindowMs({
        overrideSeconds: subscription.properties?.harnessTargetMetadata?.coalesceWindow,
        defaultSeconds : AiConfig.orchestrator.wakeDispatch.coalesceWindowSeconds
    });

    if (windowMs === 0) {
        flushSubscription(subId);
    } else {
        const state = coalesceState[subId];

        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
            flushSubscription(subId);
        }, computeFlushDelayMs({
            now          : Date.now(),
            windowMs,
            firstQueuedAt: state.firstQueuedAt,
            lastFlushAt  : lastFlushAtBySub[subId] ?? 0,
            refractoryMs : AiConfig.orchestrator.wakeDispatch.flushRefractorySeconds * 1000,
            capMs        : AiConfig.orchestrator.wakeDispatch.flushHardCapSeconds * 1000
        }));
    }
}

/**
 * @summary Whether `messageId` is already read by `recipient` — for reconciling the wake digest
 * against actual mailbox read-status. Mirrors `MailboxService.getReadAtForMessage`: the per-recipient
 * `DELIVERED_TO` edge's `readAt` when that edge exists (broadcasts + delivered DMs), else the MESSAGE
 * node's own `readAt` (direct DM). Read-status is independent of the GraphLog delta that fires the wake,
 * so a large delta (resync / data-sync jump) otherwise re-counts already-read rows as "new".
 * @param {Object} db better-sqlite3 handle (the wake daemon's graph store).
 * @param {String} messageId
 * @param {String} recipient The agent identity the wake targets.
 * @returns {Boolean} true when the message has been read by the recipient.
 * @private
 */
function isMessageReadFor(db, messageId, recipient) {
    const edge = db.prepare(
        `SELECT json_extract(data, '$.properties.readAt') AS readAt
         FROM Edges WHERE source = ? AND target = ? AND type = 'DELIVERED_TO' LIMIT 1`
    ).get(messageId, recipient);

    if (edge !== undefined) {
        return edge.readAt != null;
    }

    const node = db.prepare(
        `SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ? LIMIT 1`
    ).get(messageId);

    return node ? node.readAt != null : false;
}

/**
 * @summary Emits bounded stale-wake observability without copying mailbox content into daemon logs.
 * @param {Object} opts
 * @param {String} opts.identity Target agent identity.
 * @param {String} opts.subId Subscription id fallback.
 * @param {String} opts.phase Delivery phase (`initial` or `retry`).
 * @param {Object[]} opts.suppressed Suppressed message events.
 * @param {Number|null} opts.oldestAgeMs Oldest parseable non-future age.
 * @returns {void}
 * @private
 */
function logSuppressedMessageWakes({identity, subId, phase, suppressed, oldestAgeMs}) {
    if (suppressed.length === 0) return;

    writeLog('INFO',
        `[Wake Daemon] Suppressed ${suppressed.length} stale/invalid message wake event(s) for ` +
        `${identity || subId} at ${phase} delivery; oldestAgeMs=${oldestAgeMs ?? 'unknown'}.`
    );
}

// A digest ends with the directive `selectWakeDirective` picks: lifecycle-first on a pure heartbeat, own lane
// first on a normal or low content wake, none at high priority. Its single canonical, testable authority is
// `./wakeLaneDirective.mjs`; keep the wording there, not duplicated here, so the discussion / ticket / source cannot silently drift.

/**
 * @summary Flushes the coalesced wake queue into a priority-tagged digest.
 *
 * The digest header carries the highest coalesced message priority so agent policy can
 * interrupt immediately for `high` wakes while deferring `normal` and `low` wakes until
 * the active lifecycle task has completed its required handoff.
 */
async function flushSubscription(subId) {
    const state = coalesceState[subId];
    if (!state) return;

    // Participation is read again here, not inherited from queue time: a bench recorded while the wake waited in
    // the coalescing window drops it, and an unread participation keeps the queue for the next attempt
    const permission = wakeTargetPermission(state.subscription.properties?.agentIdentity, participation);

    if (permission === 'unread') {
        state.timer = setTimeout(() => flushSubscription(subId), AiConfig.orchestrator.wakeDispatch.pollIntervalMs);
        return;
    }

    if (permission === 'benched') {
        delete coalesceState[subId];
        writeLog('INFO', `[Wake Daemon] Dropped ${state.queue.length} queued wake event(s) for ` +
                         `${state.subscription.properties?.agentIdentity || subId}: its identity node records it non-active.`);
        return;
    }

    // Defer while a heavy GraphLog / data-sync delta is still settling: mid-sync the per-message
    // read-state lookup is transiently inconsistent, so already-read backlog would leak into the
    // "N new messages" count and spoof a HIGH digest priority. Keep the coalesced queue intact + re-arm;
    // the cap inside shouldDeferFlush guarantees a genuine wake is delayed, never dropped.
    if (shouldDeferFlush({now: Date.now(), lastHeavyPollAt, deferCount: state.deferCount})) {
        state.deferCount = (state.deferCount || 0) + 1;
        state.timer      = setTimeout(() => flushSubscription(subId), HEAVY_DELTA_SETTLE_MS);
        return;
    }

    // One delivery owner per subscription: an unresolved adapter attempt (direct or retry) defers
    // this flush — the queue stays intact and keeps absorbing arrivals, and the short re-check
    // lands after the in-flight attempt resolves (the defer idiom above, at poll cadence).
    if (deliveryInFlight.has(subId)) {
        state.timer = setTimeout(() => flushSubscription(subId), AiConfig.orchestrator.wakeDispatch.pollIntervalMs);
        return;
    }

    // Flush-time refractory gate: this timer's delay was computed at ARM time, so it cannot have
    // seen a delivery that CONFIRMED after arming — canonically, events queued while the previous
    // digest was in flight. Re-armed to the boundary here (cap still beats refractory), those
    // events land as the NEXT properly-spaced digest instead of a back-to-back double prompt.
    const flushWindowMs = resolveCoalesceWindowMs({
        overrideSeconds: state.subscription.properties?.harnessTargetMetadata?.coalesceWindow,
        defaultSeconds : AiConfig.orchestrator.wakeDispatch.coalesceWindowSeconds
    });
    const holdMs = computeFlushHoldMs({
        now          : Date.now(),
        windowMs     : flushWindowMs,
        firstQueuedAt: state.firstQueuedAt,
        lastFlushAt  : lastFlushAtBySub[subId] ?? 0,
        refractoryMs : AiConfig.orchestrator.wakeDispatch.flushRefractorySeconds * 1000,
        capMs        : AiConfig.orchestrator.wakeDispatch.flushHardCapSeconds * 1000
    });

    if (holdMs > 0) {
        state.timer = setTimeout(() => flushSubscription(subId), holdMs);
        return;
    }

    const { queue, subscription, watermarkGraphTip, watermarkResetCeiling } = state;
    delete coalesceState[subId]; // reset

    if (queue.length === 0) return;

    const identity = subscription.properties?.agentIdentity;

    let messages = [], tasks = [], permissions = [], heartbeats = [];
    for (const ev of queue) {
        if (ev.type === 'message') messages.push(ev);
        else if (ev.type === 'task') tasks.push(ev);
        else if (ev.type === 'permission') permissions.push(ev);
        else if (ev.type === 'heartbeat') heartbeats.push(ev);
    }

    // A large GraphLog delta (resync / data-sync jump) re-includes already-read message rows, so the raw
    // delta over-counts "new messages" and can spoof a HIGH digest priority. Reconcile against actual
    // read-status: keep only genuinely-unread messages for the count / preview / priority — without
    // dropping real wakes (unread messages, tasks, permissions, and heartbeats all still fire).
    messages = messages.filter(ev => !isMessageReadFor(db, ev.messageId, identity));

    // Already-woken GraphLog dedup: drop events the recipient was already woken for
    // (logId <= the per-subscription watermark) so a re-queued backlog can't inflate the "N new" count
    // or spoof a HIGH digest from a stale message. Composes with the readAt reconcile above + the
    // heavy-delta defer at the top — reconciling on the right axis (already-woken, not merely unread).
    const watermark = clampWatermark(wokenWatermark[subId] ?? 0, watermarkGraphTip, watermarkResetCeiling);
    messages    = filterEventsByWatermark(messages,    watermark);
    tasks       = filterEventsByWatermark(tasks,       watermark);
    permissions = filterEventsByWatermark(permissions, watermark);
    heartbeats  = filterEventsByWatermark(heartbeats,  watermark);

    // Stable application-level dedup: GraphLog can re-emit the same immutable MESSAGE under a later
    // logId, so a numeric watermark alone cannot guarantee one physical wake per message/identity.
    // Claim synchronously before awaiting the adapter: another active route for this same identity
    // then sees the claim and cannot race a second prompt. The duplicate events remain "consumed"
    // below so their newer logIds still advance that route's numeric watermark.
    const messageHistory = identity
        ? (wokenMessageIdsByIdentity.get(identity) || new Set())
        : new Set();
    if (identity && !wokenMessageIdsByIdentity.has(identity)) {
        wokenMessageIdsByIdentity.set(identity, messageHistory);
    }
    const messageClaims     = claimUnwokenMessages(messages, messageHistory),
          duplicateMessages = messageClaims.duplicates;
    messages = messageClaims.claimed;

    // Canonical mailbox-age gate: stable-id claims happen first so an old replay is durably consumed,
    // then only still-live messages may affect digest count, preview, or priority. Mailbox state stays
    // untouched; old unread material remains available to explicit inbox recovery.
    const messageFreshness = partitionMessageWakesByFreshness(messages);
    messages = messageFreshness.eligible;
    logSuppressedMessageWakes({
        identity,
        subId,
        phase      : 'initial',
        suppressed : messageFreshness.suppressed,
        oldestAgeMs: messageFreshness.oldestAgeMs
    });

    // Mixed-wake heartbeat suppression (digest content only): a heartbeat is the idle-watchdog nudge,
    // but when it coalesces with an actionable wake (message / task / permission) the agent is already
    // being woken — so the redundant heartbeat is dropped FROM THE DIGEST. A heartbeat-only queue still
    // delivers, including through interactive osascript/tmux adapters: this is the correctly-scoped
    // successor to the per-adapter evaluateSubscription drop that had killed ALL interactive heartbeats.
    // `consumedHeartbeats` keeps the dropped logIds for the watermark below so a re-queued backlog
    // cannot re-deliver them.
    const consumedHeartbeats = heartbeats;
    if (messages.length > 0 || tasks.length > 0 || permissions.length > 0) {
        heartbeats = [];
    }

    const consumedMessages = [...messages, ...messageFreshness.suppressed, ...duplicateMessages];

    // Nothing genuinely-new survived (the delta was entirely already-read or already-woken) → suppress.
    // A stable-id duplicate may carry a newer GraphLog row, so consume that position before returning.
    if (messages.length === 0 && tasks.length === 0 && permissions.length === 0 && heartbeats.length === 0) {
        const consumedMax = maxLogId(consumedMessages);
        if (consumedMax !== null && consumedMax > (wokenWatermark[subId] ?? 0)) {
            wokenWatermark[subId] = consumedMax;
            persistWokenState();
        }
        return;
    }

    const events = {messages, tasks, permissions, heartbeats};

    // Hoisted so the watermark advance below can see an UNKNOWN attempt: an un-abortable transport
    // that timed out may or may not have reached the seat, so its events must not be marked handled.
    let flushOutcome = null;

    if (pendingDeliveryRetries.has(subId)) {
        // Merge-don't-stack: an undelivered digest for this subscription is still pending retry —
        // the seat has NOT seen that block, so dispatching a second one would stack two [WAKE]
        // blocks into one eventual prompt (the observed double-block delivery). Merge this flush's
        // surviving events into the pending entry instead (enqueueDeliveryRetry unions; the
        // watermark advance below still runs) — the retry path delivers ONE union digest when the
        // target recovers. Presence-aware mid-turn detection deliberately stays OUT of this
        // daemon (the presence-aware wake-policy layer owns it); this covers the
        // daemon-observable undelivered state.
        enqueueDeliveryRetry(subscription, identity, events);
    } else {
        const deliveryEvidence = buildWakeDeliveryEvidence(events);
        const digest           = buildWakeDigest(identity, events);

        // Delivery to per-harness adapter, under the per-subscription in-flight reservation. A
        // 'failed' outcome (the dispatch threw against a live target) re-queues for retry —
        // carrying the EVENTS, not just this digest string, so a second failure for the same
        // subscription coalesces them without loss. ONLY a confirmed 'delivered' arms the
        // refractory and emits the uniform counting line (direct and retry symmetrically); a
        // 'skipped' fail-closed refusal does neither — its branch-local log already carries why.
        deliveryInFlight.add(subId);
        let deliveryOutcome;
        try {
            deliveryOutcome = await deliverDigestBounded(subscription, digest, deliveryEvidence);
        } finally {
            deliveryInFlight.delete(subId);
        }

        flushOutcome = deliveryOutcome;

        if (deliveryOutcome === 'failed') {
            enqueueDeliveryRetry(subscription, identity, events);
        } else if (deliveryOutcome === 'delivered') {
            clearTerminalDeliveryFailure(subId);
            lastDeliveryFailureClassBySub.delete(subId);
            lastFlushAtBySub[subId] = Date.now();
            writeLog('INFO',
                `[Wake Dispatch] ${identity || subId}: outcome=delivered priority=${getHighestWakePriority(messages)} ` +
                `messages=${messages.length} tasks=${tasks.length} permissions=${permissions.length} heartbeats=${heartbeats.length}`
            );
        } else if (deliveryOutcome === 'unknown') {
            // Arm the refractory WITHOUT advancing the watermark. The two carry different claims:
            // the refractory says "do not wake this seat again soon" — prudent, because the attempt
            // may have landed; the watermark says "these events are handled" — unproven, and
            // asserting it would silently drop the wake if the orphan never arrived. Never retried
            // here: an immediate re-offer is what produced the observed 8-second duplicates. The
            // events survive below and re-enter a later flush only while they are still unread, so
            // an orphan that did land self-heals into silence once the seat reads it.
            lastFlushAtBySub[subId] = Date.now();
        }
    }

    // Advance the per-subscription watermark to the highest delivered logId so these events are not
    // re-counted if the backlog is re-queued; persist for restart durability. logId is monotonic
    // (append-only GraphLog), so genuinely-new events always land strictly above this mark.
    const deliveredMax = maxLogId([...consumedMessages, ...tasks, ...permissions, ...consumedHeartbeats]);
    let   stateChanged = messages.some(message => Boolean(message.messageId));
    if (flushOutcome !== 'unknown' && deliveredMax !== null && deliveredMax > (wokenWatermark[subId] ?? 0)) {
        wokenWatermark[subId] = deliveredMax;
        stateChanged = true;
    }
    if (stateChanged) persistWokenState();
}

/**
 * @summary Classifies a queued wake digest into the scenario observed by the delivery adapter.
 * @param {Object} events Wake event arrays.
 * @returns {{scenario: String, counts: Object}}
 */
function buildWakeDeliveryEvidence({messages = [], tasks = [], permissions = [], heartbeats = []} = {}) {
    const counts = {
        messages   : messages.length,
        tasks      : tasks.length,
        permissions: permissions.length,
        heartbeats : heartbeats.length
    };

    const actionableCount = counts.messages + counts.tasks + counts.permissions;
    const correlation     = {
        messageIds   : messages.map(message => message.messageId).filter(Boolean),
        taskIds      : tasks.map(task => task.taskId).filter(Boolean),
        permissionIds: permissions.map(permission => permission.logId).filter(Boolean),
        heartbeatIds : heartbeats.map(heartbeat => heartbeat.logId).filter(Boolean)
    };

    let scenario = 'empty';
    if (counts.heartbeats > 0 && actionableCount === 0) {
        scenario = 'pure-heartbeat';
    } else if (counts.messages > 0 && counts.tasks === 0 && counts.permissions === 0 && counts.heartbeats === 0) {
        scenario = 'direct-message';
    } else if (counts.messages > 0 && counts.tasks === 0 && counts.permissions === 0 && counts.heartbeats > 0) {
        scenario = 'mixed-message-heartbeat';
    } else if (counts.heartbeats > 0 && actionableCount > 0) {
        scenario = 'mixed-actionable-heartbeat';
    } else if (actionableCount > 0) {
        scenario = 'actionable';
    }

    return {scenario, counts, correlation};
}

/**
 * @summary Formats wake-delivery evidence for live route validation logs.
 * @param {Object} evidence Scenario/count evidence from buildWakeDeliveryEvidence().
 * @param {Object} options Adapter metadata.
 * @returns {String}
 */
function formatWakeDeliveryEvidence(evidence, {adapter, adapterSource, appName}) {
    if (!evidence) return '';

    const counts = evidence.counts || {};

    const scenario       = evidence.scenario || 'unknown',
          submitBoundary = adapter === 'osascript' && appName === 'Codex'
              ? '; submitProof=attempted; turnStartProof=live-required'
              : '',
          nonceBoundary  = evidence.wakeSubmitNonce ? `; wakeSubmitNonce=${evidence.wakeSubmitNonce}` : '';

    return ` (scenario=${scenario}; route=${adapter}; adapterSource=${adapterSource}; app=${appName || ''}; ` +
        `counts=messages:${counts.messages || 0},tasks:${counts.tasks || 0},` +
        `permissions:${counts.permissions || 0},heartbeats:${counts.heartbeats || 0}${submitBoundary}${nonceBoundary})`;
}

/**
 * @summary Formats stable event identifiers for post-submit turn-start correlation logs.
 * @param {Object} evidence Scenario/count evidence from buildWakeDeliveryEvidence().
 * @returns {String}
 */
function formatWakeCorrelationEvidence(evidence = {}) {
    const correlation = evidence.correlation || {},
          parts       = [];

    if (correlation.messageIds?.length) {
        parts.push(`messageIds=${correlation.messageIds.slice(-3).join(',')}`);
    }
    if (correlation.taskIds?.length) {
        parts.push(`taskIds=${correlation.taskIds.slice(-3).join(',')}`);
    }
    if (correlation.permissionIds?.length) {
        parts.push(`permissionLogIds=${correlation.permissionIds.slice(-3).join(',')}`);
    }
    if (correlation.heartbeatIds?.length) {
        parts.push(`heartbeatLogIds=${correlation.heartbeatIds.slice(-3).join(',')}`);
    }
    if (evidence.wakeSubmitNonce) {
        parts.push(`wakeSubmitNonce=${evidence.wakeSubmitNonce}`);
    }

    return parts.length ? `; ${parts.join('; ')}` : '';
}

/**
 * @summary Whether a delivery adapter attempts to submit a Codex prompt and therefore needs
 * nonce-backed turn-start causality evidence.
 * @param {Object} options
 * @param {String} options.adapter Resolved wake adapter.
 * @param {String} [options.appName] Target app name.
 * @returns {Boolean}
 */
function isCodexSubmitProofAdapter({adapter, appName}) {
    return appName === 'Codex' && (adapter === 'osascript' || adapter === 'test-codex-submit');
}

/**
 * @summary Appends a hook-visible nonce to a Codex wake digest without changing wake semantics.
 * @param {String} digest Wake digest body.
 * @param {String} wakeSubmitNonce Per-submit correlation id.
 * @returns {String}
 */
function appendCodexWakeSubmitNonce(digest, wakeSubmitNonce) {
    if (!wakeSubmitNonce) return digest;
    return `${digest}\n\n<!-- ${CODEX_WAKE_SUBMIT_NONCE_PREFIX}${wakeSubmitNonce} -->`;
}

/**
 * @summary Reads the first turn-presence interval that started after a wake submit attempt.
 *
 * The Codex prompt-submit hook writes `AGENT_TURN_PRESENCE` at the actual turn boundary. Terminal
 * updates can later change `source` to `add_memory`, so source is diagnostic only. Until the wake
 * payload carries a nonce into the prompt-submit hook, this query is timestamp-window evidence: useful
 * for classifying no-turn-start failures, but not proof that the scripted Enter rather than a later
 * human Enter caused a matching turn.
 *
 * @param {Object} sqlite better-sqlite3 handle.
 * @param {String} agentIdentity Recipient AgentIdentity node id.
 * @param {String} sinceIso Submit-attempt timestamp.
 * @param {Object} [options]
 * @param {String} [options.wakeSubmitNonce] Required wake-submit nonce for causal matches.
 * @returns {Object|null}
 */
function findTurnPresenceAfter(sqlite, agentIdentity, sinceIso, {wakeSubmitNonce} = {}) {
    const params      = [agentIdentity, sinceIso];
    let   nonceFilter = '';

    if (wakeSubmitNonce) {
        nonceFilter = `AND json_extract(data, '$.properties.wakeSubmitNonce') = ?`;
        params.push(wakeSubmitNonce);
    }

    const row = sqlite.prepare(`
        SELECT data FROM Nodes
        WHERE (
            json_extract(data, '$.label') = 'AGENT_TURN_PRESENCE'
            OR json_extract(data, '$.type') = 'AGENT_TURN_PRESENCE'
        )
          AND json_extract(data, '$.properties.agentIdentity') = ?
          AND json_extract(data, '$.properties.startedAt') >= ?
          ${nonceFilter}
        ORDER BY json_extract(data, '$.properties.startedAt') ASC
        LIMIT 1
    `).get(...params);

    if (!row?.data) return null;

    try {
        return JSON.parse(row.data).properties || null;
    } catch {
        return null;
    }
}

/**
 * @summary Schedules a bounded Codex submit-attempt observer using turn-presence rows.
 *
 * This is evidence-only: it does not retry, alter the submit primitive, or gate delivery. It converts
 * `turnStartProof=live-required` into one of three durable log outcomes when the graph oracle is
 * available: `wake-submit-started`, `wake-submit-not-started`, or `wake-submit-unknown`. The started
 * outcome is reserved for a nonce-correlated turn-presence row; timestamp-window-only matches are
 * ambiguous because a later human Enter can create the same active-turn evidence.
 *
 * @param {Object} subscription WAKE_SUBSCRIPTION node.
 * @param {Date} submitAttemptedAt Timestamp immediately before the submit adapter ran.
 * @param {Object} deliveryEvidence Scenario/count/correlation evidence.
 * @returns {void}
 */
function scheduleCodexTurnStartProof(subscription, submitAttemptedAt, deliveryEvidence = {}) {
    const timeoutMs = CODEX_TURN_START_PROOF_TIMEOUT_MS,
          pollMs    = Math.max(50, CODEX_TURN_START_PROOF_POLL_MS);

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;

    const agentIdentity   = subscription.properties?.agentIdentity,
          submitIso       = submitAttemptedAt.toISOString(),
          deadlineAt      = Date.now() + timeoutMs,
          correlation     = formatWakeCorrelationEvidence(deliveryEvidence),
          wakeSubmitNonce = deliveryEvidence.wakeSubmitNonce;

    if (!agentIdentity) {
        writeLog('WARN',
            `[Wake Daemon] Turn-start proof wake-submit-unknown ${subscription.id}: ` +
            `missing subscription.properties.agentIdentity${correlation}`
        );
        return;
    }
    if (!wakeSubmitNonce) {
        writeLog('WARN',
            `[Wake Daemon] Turn-start proof wake-submit-unknown ${subscription.id} ` +
            `for ${agentIdentity}: missing wakeSubmitNonce${correlation}`
        );
        return;
    }

    const poll = () => {
        try {
            const turn = findTurnPresenceAfter(db, agentIdentity, submitIso, {wakeSubmitNonce});
            if (turn) {
                const latencyMs = Math.max(0, new Date(turn.startedAt).getTime() - submitAttemptedAt.getTime());
                writeLog('INFO',
                    `[Wake Daemon] Turn-start proof wake-submit-started ${subscription.id} ` +
                    `for ${agentIdentity} after ${latencyMs}ms ` +
                    `(correlation=nonce; turnId=${turn.turnId || 'unknown'}; startedAt=${turn.startedAt}; ` +
                    `source=${turn.source || 'unknown'}${correlation})`
                );
                return;
            }

            const ambiguousTurn = findTurnPresenceAfter(db, agentIdentity, submitIso);
            if (ambiguousTurn) {
                const latencyMs = Math.max(0, new Date(ambiguousTurn.startedAt).getTime() - submitAttemptedAt.getTime());
                writeLog('WARN',
                    `[Wake Daemon] Turn-start proof wake-submit-unknown ${subscription.id} ` +
                    `for ${agentIdentity} after ${latencyMs}ms ` +
                    `(correlation=timestamp-window-without-nonce; turnId=${ambiguousTurn.turnId || 'unknown'}; ` +
                    `startedAt=${ambiguousTurn.startedAt}; source=${ambiguousTurn.source || 'unknown'}${correlation})`
                );
                return;
            }
        } catch (error) {
            writeLog('WARN',
                `[Wake Daemon] Turn-start proof wake-submit-unknown ${subscription.id} ` +
                `for ${agentIdentity}: ${error.message}${correlation}`
            );
            return;
        }

        if (Date.now() >= deadlineAt) {
            writeLog('WARN',
                `[Wake Daemon] Turn-start proof wake-submit-not-started ${subscription.id} ` +
                `for ${agentIdentity} after ${timeoutMs}ms since ${submitIso} ` +
                `(correlation=nonce${correlation})`
            );
            return;
        }

        const timer = setTimeout(poll, pollMs);
        timer.unref?.();
    };

    const timer = setTimeout(poll, pollMs);
    timer.unref?.();
}

// Bounded retry store for wakes whose adapter dispatch THREW (a live-target delivery failure). The
// global lastSyncId tail cursor consumes the source GraphLog events regardless
// of delivery outcome, so a failed delivery is otherwise lost; this holds the failed EVENTS and
// rebuilds + re-attempts the digest on later poll cycles, independent of the cursor — coalescing
// repeated same-subscription failures so no earlier wake is overwritten. After the cap the wake is
// dropped with a terminal error so a persistently-failing target cannot storm or wedge the loop.
const MAX_DELIVERY_RETRIES          = Number(process.env.WAKE_MAX_DELIVERY_RETRIES) || 5;
const pendingDeliveryRetries        = new Map(); // subscriptionId -> {subscription, identity, events, attempts, nextAttemptAt}
const lastDeliveryFailureClassBySub = new Map();

/**
 * @summary Collapse an adapter error into a bounded, non-secret operator-health classification.
 * Raw messages can carry envelope paths, endpoints, or credentials and never enter the receipt.
 * @param {*} error
 * @param {String} adapter
 * @returns {String}
 * @private
 */
function classifyDeliveryFailure(error, adapter) {
    const
        code    = error?.code || error?.cause?.code,
        message = String(error?.message || '');

    if (code === 'ECONNREFUSED' || message.includes('ECONNREFUSED')) return 'connection-refused';
    if (error?.name === 'AbortError' || code === 'ABORT_ERR') return 'attempt-aborted';
    if (message.includes('authority tuple changed')) return 'authority-retarget-refused';
    if (message.includes('requires a readable seat envelope') || message.includes('envelope at') || message.includes('envelope')) return 'invalid-envelope';
    if (message.includes('HTTP ')) return 'http-status';

    return `${adapter || 'unknown'}-delivery`.slice(0, 80);
}

/**
 * @summary Delivers a wake digest through {@link dispatchLocalWake} under `wakeDispatch.attemptTimeoutSeconds`.
 *
 * Pre-delivery policy gates (cloud-mode GUI refusal, Codex submit-proof nonce minting, and
 * test-adapter observability logs) and serialized target-presence revalidation (`beforeDispatch`)
 * run here; transport selection, global focus-safety serialization, and timeout racing are
 * delegated to `localWakeAdapters.mjs`.
 *
 * @param {Object} subscription WAKE_SUBSCRIPTION node.
 * @param {String} digest Wake digest body.
 * @param {Object} [deliveryEvidence={}] Scenario/count evidence for Codex validation logs.
 * @returns {Promise<('delivered'|'skipped'|'failed'|'unknown')>}
 */
async function deliverDigestBounded(subscription, digest, deliveryEvidence = {}) {
    const meta                           = subscription.properties?.harnessTargetMetadata || {};
    const {instanceAddress, addressType} = resolveInstanceAddress(meta);
    const defaultAdapter                 = process.platform === 'darwin' ? 'osascript' : 'tmux';
    const adapter                        = meta.adapter || defaultAdapter;
    const adapterSource                  = meta.adapter ? 'metadata' : 'platform-default';
    const wakeSubmitNonce                = isCodexSubmitProofAdapter({adapter, appName: meta.appName}) ? crypto.randomUUID() : null;
    const dispatchDigest                 = wakeSubmitNonce ? appendCodexWakeSubmitNonce(digest, wakeSubmitNonce) : digest;
    const proofEvidence                  = wakeSubmitNonce ? {...deliveryEvidence, wakeSubmitNonce} : deliveryEvidence;
    const evidenceLabel                  = formatWakeDeliveryEvidence(proofEvidence, {adapter, adapterSource, appName: meta.appName});
    const requiresFreshTargetPresence    = Boolean(addressType && addressType !== 'userDataDir' && instanceAddress);

    if (adapter === 'osascript' && AiConfig.orchestrator.deploymentMode === 'cloud') {
        writeLog('WARN',
            `[Wake Daemon] Refused osascript wake for ${subscription.id}: ` +
            `deploymentMode='cloud' prohibits local GUI targeting.`
        );
        return 'skipped';
    }

    if (adapter === 'test-codex-submit') {
        if (requiresFreshTargetPresence && !assertFreshTargetPresence(subscription, {addressType})) {
            return 'skipped';
        }
        const submitAttemptedAt = new Date();
        writeLog('INFO', `[Wake Daemon] Submit attempted ${subscription.id} via test-codex-submit to Codex${evidenceLabel}`);
        scheduleCodexTurnStartProof(subscription, submitAttemptedAt, proofEvidence);
        return 'delivered';
    }

    if (adapter === 'test-fail') {
        writeLog('INFO', `[Wake Daemon Test-Fail Adapter] Attempted ${subscription.id}: ${dispatchDigest}`);
    } else if (adapter === 'test-hang') {
        writeLog('INFO', `[Wake Daemon Test-Hang Adapter] Attempted ${subscription.id}: ${dispatchDigest}`);
    } else if (adapter === 'test-hang-abortable') {
        writeLog('INFO', `[Wake Daemon Test-Hang-Abortable Adapter] Attempted ${subscription.id}: ${dispatchDigest}`);
    }

    const timeoutMs   = AiConfig.orchestrator.wakeDispatch.attemptTimeoutSeconds * 1000;
    const codexBinary = AiConfig.fleet.harnessBinaries.codex;

    const harnessTargetMetadata = {...meta};
    if (addressType && instanceAddress) {
        harnessTargetMetadata.addressType     = addressType;
        harnessTargetMetadata.instanceAddress = instanceAddress;
    }
    if (adapter === 'tmux' && addressType !== 'tmuxSession' && !meta.tmuxSession) {
        harnessTargetMetadata.tmuxSession = process.env.TMUX_SESSION || 'neo-agent';
    }

    const record = {
        recordKey     : nodeCrypto.createHash('sha256').update(`${subscription.id}:${dispatchDigest}`).digest('hex'),
        subscriptionId: subscription.id,
        digest        : dispatchDigest,
        route         : {
            agentIdentity        : subscription.properties?.agentIdentity || null,
            harnessTargetMetadata,
            adapterConfig        : {attemptTimeoutMs: timeoutMs, codexBinary}
        }
    };

    const daemonAdapterLog = {
        log  : adapter === 'test' ? () => {} : msg => writeLog('INFO', msg),
        warn : msg => writeLog('WARN', msg),
        error: msg => writeLog('ERROR', msg)
    };

    const beforeDispatch = requiresFreshTargetPresence
        ? () => (assertFreshTargetPresence(subscription, {addressType})
            ? {allow: true}
            : {allow: false, reason: 'target-presence-stale'})
        : undefined;

    const submitAttemptedAt = new Date();
    const result            = await dispatchLocalWake(record, {log: daemonAdapterLog, beforeDispatch});
    const outcome           = typeof result === 'string' ? result : result?.outcome;
    const outcomeReason     = typeof result === 'object' ? (result?.outcomeReason || '') : '';

    if (outcome === 'delivered') {
        if (adapter === 'test') {
            writeLog('INFO', `[Wake Daemon Test Adapter] Delivered ${subscription.id}: ${dispatchDigest}`);
        } else if (addressType === 'webhookUrl') {
            writeLog('INFO', `[Wake Daemon] Delivered ${subscription.id} via webhookUrl POST`);
        } else if (adapter === 'codex-app-server') {
            writeLog('INFO', `[Wake Daemon] Dispatched ${subscription.id} via codex-app-server send-message-v2${evidenceLabel}`);
        } else if (adapter === 'tmux') {
            writeLog('INFO', `[Wake Daemon] Delivered ${subscription.id} via tmux to session ${harnessTargetMetadata.tmuxSession || instanceAddress}${evidenceLabel}`);
        } else if (adapter === 'osascript' && meta.appName === 'Codex') {
            writeLog('INFO', `[Wake Daemon] Submit attempted ${subscription.id} via osascript to Codex${evidenceLabel}`);
            scheduleCodexTurnStartProof(subscription, submitAttemptedAt, proofEvidence);
        } else {
            writeLog('INFO', `[Wake Daemon] Delivered ${subscription.id} via ${adapter}${evidenceLabel}`);
        }
        return 'delivered';
    }

    if (outcome === 'unknown') {
        writeLog('WARN',
            `[Wake Daemon] Delivery attempt for ${subscription.id} exceeded ${timeoutMs}ms on an ` +
            'un-abortable transport — outcome UNKNOWN, not retried: the attempt may already have ' +
            'reached the seat. Still-unread events re-enter the next flush.'
        );
        return 'unknown';
    }

    if (outcome === 'skipped') {
        if (outcomeReason === 'target-presence-stale') {
            // assertFreshTargetPresence already logged the targeted refusal warning inside beforeDispatch.
        } else if (outcomeReason.startsWith('unknown-adapter:')) {
            writeLog('ERROR', `[Wake Daemon] Unknown adapter '${adapter}' for subscription ${subscription.id}`);
        } else if (outcomeReason === 'osascript-unsupported-app:undefined' || (adapter === 'osascript' && !meta.appName)) {
            writeLog('ERROR', `[Wake Daemon] Cannot deliver subscription ${subscription.id}: harnessTargetMetadata.appName is missing/empty. Skipping delivery.${evidenceLabel}`);
        } else if (outcomeReason === 'codex-focus-seed-missing') {
            writeLog('WARN', `[Wake Daemon] Codex UI wake delivery refused for ${subscription.id}: no validated composer-focus primitive (codex-focus-seed-missing).`);
        } else {
            writeLog('WARN', `[Wake Daemon] Skipped delivery for ${subscription.id} via ${adapter}: ${outcomeReason}${evidenceLabel}`);
        }
        return 'skipped';
    }

    if (outcome === 'deferred') {
        lastDeliveryFailureClassBySub.set(subscription.id, 'deferred');
        writeLog('WARN', `[Wake Daemon] Deferred delivery for ${subscription.id} via ${adapter}: ${outcomeReason}${evidenceLabel}`);
        return 'failed';
    }

    if (!outcomeReason && adapter !== 'test-fail') {
        lastDeliveryFailureClassBySub.set(subscription.id, 'attempt-timeout');
        writeLog('ERROR',
            `[Wake Daemon] Delivery attempt for ${subscription.id} exceeded ${timeoutMs}ms — ` +
            'resolved as failed (retry path); the abort cancelled the in-flight request.'
        );
    } else {
        const reason = outcomeReason || 'test-fail adapter: simulated delivery failure';
        lastDeliveryFailureClassBySub.set(subscription.id, classifyDeliveryFailure({message: reason}, adapter));
        writeLog('ERROR', `[Wake Daemon] Failed to deliver via ${adapter}: ${reason}`);
    }

    return 'failed';
}

/**
 * @summary Queues a failed wake for a bounded retry, keyed by subscription id and holding the wake
 * EVENTS (not a pre-built digest). A second failure for the same subscription COALESCES — its events
 * merge into the pending entry (the watermark advanced between flushes, so the sets are disjoint →
 * concat, no loss) and the digest is rebuilt over the union at retry time. The running attempt count
 * is preserved so the target's consecutive-failure cap still applies.
 * @param {Object} subscription WAKE_SUBSCRIPTION node.
 * @param {String} identity Recipient agent identity (for the rebuilt digest).
 * @param {Object} events `{messages, tasks, permissions, heartbeats}` arrays from the failed flush.
 * @returns {void}
 */
function enqueueDeliveryRetry(subscription, identity, events) {
    // only a known bench drops the failed delivery's events; an unread participation keeps them for the retry
    if (wakeTargetPermission(identity, participation) === 'benched') {
        writeLog('INFO', `[Wake Daemon] Dropped a failed wake's retry for ${identity || subscription.id}: its identity node records it non-active.`);
        return;
    }

    const subId    = subscription.id,
          existing = pendingDeliveryRetries.get(subId);

    if (existing) {
        existing.events = {
            messages   : [...existing.events.messages,    ...events.messages],
            tasks      : [...existing.events.tasks,       ...events.tasks],
            permissions: [...existing.events.permissions, ...events.permissions],
            heartbeats : [...existing.events.heartbeats,  ...events.heartbeats]
        };
        return;
    }

    pendingDeliveryRetries.set(subId, {
        subscription,
        identity,
        events,
        attempts     : 0,
        nextAttemptAt: Date.now() + AiConfig.orchestrator.wakeDispatch.pollIntervalMs
    });
}

/**
 * @summary Re-attempts due wake-delivery retries; called once per poll cycle. A success clears the
 * entry; a repeat failure increments the attempt count with linear backoff; exceeding
 * `MAX_DELIVERY_RETRIES` drops the entry with a terminal ERROR so a persistently-unreachable target
 * cannot storm or wedge the loop.
 * @returns {Promise<void>}
 */
async function attemptDeliveryRetries() {
    if (pendingDeliveryRetries.size === 0) return;

    // Both are read once per pass so every entry rescheduled below is measured against the same
    // clock and the same cadence: a mid-pass config re-resolve would otherwise let two entries in
    // one loop compute their backoff from different units.
    const now            = Date.now(),
          pollIntervalMs = AiConfig.orchestrator.wakeDispatch.pollIntervalMs;

    for (const [subId, entry] of pendingDeliveryRetries) {
        if (entry.nextAttemptAt > now) continue;

        const permission = wakeTargetPermission(entry.subscription.properties?.agentIdentity || entry.identity, participation);

        if (permission === 'benched') {
            writeLog('INFO', `[Wake Daemon] Dropped a pending wake retry for ${entry.identity || subId}: its identity node records it non-active.`);
            pendingDeliveryRetries.delete(subId);
            continue;
        }

        // an unread participation keeps the entry, and its attempt count, until a read answers
        if (permission === 'unread') continue;

        // Snapshot-and-swap: THIS attempt delivers the snapshot while the map entry stays live
        // with an empty event set — a direct flush that finds this sub pending merges into
        // `entry.events` (the union path), and because the attempt only ever clears what it
        // took, events merged DURING the adapter await survive the outcome instead of being
        // deleted unseen (the after-await race).
        const snapshot = entry.events;
        entry.events   = {messages: [], tasks: [], permissions: [], heartbeats: []};

        // Re-apply BOTH delivery-time eligibility axes used by the initial digest: a message read
        // between attempts must not re-deliver, and a message that crosses the canonical age horizon
        // while queued must not regain urgency through retry. The watermark is deliberately NOT
        // re-applied — it advanced past these events on the first attempt, and retry exists to deliver
        // the still-eligible below-watermark snapshot.
        const attemptNow       = Date.now(),
              unreadMessages   = snapshot.messages.filter(ev => !isMessageReadFor(db, ev.messageId, entry.identity)),
              messageFreshness = partitionMessageWakesByFreshness(unreadMessages, attemptNow),
              liveMessages     = messageFreshness.eligible;

        logSuppressedMessageWakes({
            identity   : entry.identity,
            subId,
            phase      : 'retry',
            suppressed : messageFreshness.suppressed,
            oldestAgeMs: messageFreshness.oldestAgeMs
        });

        if (liveMessages.length === 0 && snapshot.tasks.length === 0 &&
            snapshot.permissions.length === 0 && snapshot.heartbeats.length === 0
        ) {
            // The swap above is synchronous, so the live entry cannot have gained events yet —
            // the entry retires whole.
            pendingDeliveryRetries.delete(subId);
            const dropReason = unreadMessages.length === 0
                ? 'all queued messages were read before re-delivery'
                : 'all queued messages became stale or invalid before re-delivery';
            writeLog('INFO', `[Wake Daemon] Retry for ${subId} dropped: ${dropReason}.`);
            continue;
        }

        const retryEvents      = {...snapshot, messages: liveMessages};
        const deliveryEvidence = buildWakeDeliveryEvidence(retryEvents);
        const digest           = buildWakeDigest(entry.identity, retryEvents);

        deliveryInFlight.add(subId);
        let outcome;
        try {
            outcome = await deliverDigestBounded(entry.subscription, digest, deliveryEvidence);
        } finally {
            deliveryInFlight.delete(subId);
        }

        const mergedDuringAwait =
            entry.events.messages.length + entry.events.tasks.length +
            entry.events.permissions.length + entry.events.heartbeats.length > 0;

        if (outcome === 'failed') {
            // Restore the undelivered snapshot INTO the live entry — union with anything merged
            // during the await (the sets are disjoint by watermark, so concat is loss-free).
            entry.events = {
                messages   : [...liveMessages,         ...entry.events.messages],
                tasks      : [...snapshot.tasks,       ...entry.events.tasks],
                permissions: [...snapshot.permissions, ...entry.events.permissions],
                heartbeats : [...snapshot.heartbeats,  ...entry.events.heartbeats]
            };
            entry.attempts += 1;
            if (entry.attempts >= MAX_DELIVERY_RETRIES) {
                pendingDeliveryRetries.delete(subId);
                recordTerminalDeliveryFailure(
                    entry.subscription,
                    entry.identity,
                    lastDeliveryFailureClassBySub.get(subId) || 'delivery-failed'
                );
                lastDeliveryFailureClassBySub.delete(subId);
                writeLog('ERROR',
                    `[Wake Daemon] Giving up wake delivery for ${subId} after ${entry.attempts} failed attempts; wake dropped.`
                );
            } else {
                entry.nextAttemptAt = now + pollIntervalMs * entry.attempts;
            }
        } else if (outcome === 'delivered') {
            // The snapshot reached the seat: a confirmed delivery arms the refractory and counts
            // on the SAME dispatch surface as the direct path. Events merged during the await
            // stay pending as a fresh cycle (new events, new attempt budget); an unchanged entry
            // retires.
            lastFlushAtBySub[subId] = Date.now();
            clearTerminalDeliveryFailure(subId);
            lastDeliveryFailureClassBySub.delete(subId);
            writeLog('INFO',
                `[Wake Dispatch] ${entry.identity || subId}: outcome=delivered priority=${getHighestWakePriority(liveMessages)} ` +
                `messages=${liveMessages.length} tasks=${snapshot.tasks.length} permissions=${snapshot.permissions.length} ` +
                `heartbeats=${snapshot.heartbeats.length} via=retry attempt=${entry.attempts + 1}`
            );
            if (mergedDuringAwait) {
                entry.attempts      = 0;
                entry.nextAttemptAt = now + pollIntervalMs;
            } else {
                pendingDeliveryRetries.delete(subId);
            }
        } else if (outcome === 'unknown') {
            // The bound elapsed on an un-abortable transport: the snapshot may already be in the
            // seat, and nothing here can tell. Restore it (a loss is worse than a late re-offer),
            // arm the refractory (it may have landed), and — critically — do NOT increment
            // `attempts`. An unknown outcome is not a failure, so counting it would march the entry
            // toward the terminal "wake dropped" line below, which asserts a loss that was never
            // observed. Back off harder than a known failure: if the orphan did land, the seat
            // reads those messages and they leave `liveMessages` on their own before we try again.
            entry.events = {
                messages   : [...liveMessages,         ...entry.events.messages],
                tasks      : [...snapshot.tasks,       ...entry.events.tasks],
                permissions: [...snapshot.permissions, ...entry.events.permissions],
                heartbeats : [...snapshot.heartbeats,  ...entry.events.heartbeats]
            };
            lastFlushAtBySub[subId] = Date.now();
            entry.nextAttemptAt     = now + pollIntervalMs * (entry.attempts + 2);
            writeLog('WARN',
                `[Wake Daemon] Retry for ${subId} returned UNKNOWN (un-abortable transport timed out); ` +
                'events retained, attempt NOT counted, next offer deferred — the attempt may already have landed.'
            );
        } else {
            // 'skipped': the route refused fail-closed (stale presence, bad metadata) — the
            // refusal's branch-local log carries why, nothing counts, no refractory. Events
            // merged during the await keep their fresh cycle rather than being silently lost.
            if (mergedDuringAwait) {
                entry.attempts      = 0;
                entry.nextAttemptAt = now + pollIntervalMs;
            } else {
                pendingDeliveryRetries.delete(subId);
            }
            writeLog('INFO',
                `[Wake Daemon] Retry for ${subId} skipped by the adapter route (fail-closed refusal); ` +
                (mergedDuringAwait ? 'events merged mid-attempt stay pending.' : 'entry retired.')
            );
        }
    }
}

/**
 * @summary Resolves generic instance-address metadata with legacy field compatibility.
 * @param {Object} meta Subscription harnessTargetMetadata.
 * @returns {{instanceAddress: (String|null), addressType: (String|null)}}
 */
function resolveInstanceAddress(meta = {}) {
    const addressType = meta.addressType
        || (meta.userDataDir ? 'userDataDir' : null);

    const instanceAddress = meta.instanceAddress
        || (addressType === 'userDataDir' ? meta.userDataDir : null);

    return {
        instanceAddress: instanceAddress || null,
        addressType    : addressType || null
    };
}

/**
 * @summary Requires fresh HarnessPresence before immediate address-specific dispatch. Applied to
 * `pid` / `tmuxSession` / `webhookUrl`; NOT applied to `userDataDir`, whose `getInstancePid`
 * resolution at dispatch is a stronger, live liveness proof (the caller exempts it).
 * @param {Object} subscription WAKE_SUBSCRIPTION node.
 * @param {Object} address Resolved address tuple.
 * @returns {Boolean}
 */
function assertFreshTargetPresence(subscription, {addressType}) {
    const presence = getActiveHarnessPresence(db, {
        subscriptionId: subscription.id,
        agentIdentity : subscription.properties?.agentIdentity
    });

    if (isHarnessPresenceFresh(presence)) return true;

    writeLog('WARN',
        `[Wake Daemon] Targeted wake refused for ${subscription.id}: ` +
        `addressType='${addressType}' requires fresh HarnessPresence. ` +
        `Failing closed; recipient will pick up the unread event on next turn.`
    );
    return false;
}

/**
 * @summary Assigns the config-derived module-scope paths (DB_PATH / DAEMON_DATA_DIR / STATE_FILE /
 * LOG_FILE / WOKEN_WATERMARK_FILE / DELIVERY_FAILURE_STATE_FILE / PID_FILE) + runs their one-shot
 * startup side-effects (data-dir ensure, archived-log prune, durable-state loads). Deferred out of module-load so the
 * assertConfigFresh guard in main() can fail-fast on a stale memory-core overlay BEFORE any
 * `memoryCoreConfig` deref crashes with a cryptic `undefined` (the stale-overlay fail-fast class).
 * @protected
 */
function initConfigDerivedState() {
    DB_PATH              = memoryCoreConfig.storagePaths.graph;
    DAEMON_DATA_DIR      = memoryCoreConfig.wakeDaemon.dataDir;
    STATE_FILE           = path.join(DAEMON_DATA_DIR, 'lastSyncId');
    LOG_FILE             = path.join(DAEMON_DATA_DIR, 'wake-daemon.log');
    WOKEN_WATERMARK_FILE = path.join(DAEMON_DATA_DIR, 'woken-watermark.json');
    DELIVERY_FAILURE_STATE_FILE = path.join(DAEMON_DATA_DIR, 'wake-delivery-failures.json');
    PID_FILE             = path.join(DAEMON_DATA_DIR, 'wake-daemon.pid');

    fs.ensureDirSync(DAEMON_DATA_DIR);     // data dir must exist before any state-file write
    pruneOldLogs();                        // one-shot reaper for archived logs older than retention
    const wokenState = loadWokenState();
    wokenWatermark            = wokenState.watermarks;
    wokenMessageIdsByIdentity = wokenState.messageIdsByIdentity;
    terminalDeliveryFailures  = loadTerminalDeliveryFailures();
}

// Start loop
async function main() {
    // Fail-fast on a stale memory-core config overlay with the actionable --migrate-config message,
    // BEFORE initConfigDerivedState() derefs memoryCoreConfig.
    const {findings} = memoryCoreConfig.validateRequiredEnv({entrypoint: 'wake-daemon'});
    await assertConfigFresh({
        requiredFindings: findings,
        serverPath      : fileURLToPath(new URL('../../mcp/server/memory-core/', import.meta.url))
    });

    initConfigDerivedState();

    await enforceSingleton();

    db = initializeDatabase(DB_PATH);
    pruneTerminalDeliveryFailures(getActiveShapeCSubscriptions(db));

    // Read lastSyncId
    lastSyncId = getLastSyncId(db, STATE_FILE);

    writeLog('INFO', `[Wake Daemon] Started. Tail-syncing from GraphLog ID: ${lastSyncId}`);

    pollLoop();
}

// Process-entry only: run the boot guard + start the daemon ONLY when this file is the main module,
// never on import — preserves the process-entry isolation invariant (mirrors the kb-* daemons). On a
// stale overlay assertConfigFresh exits 1 with the actionable message; other startup errors → stderr + exit 1.
if (isEntryModule(import.meta.url)) {
    main().catch(err => {
        process.stderr.write(`[Wake Daemon] Daemon start failed: ${err && err.stack ? err.stack : err}\n`);
        process.exit(1);
    });
}
