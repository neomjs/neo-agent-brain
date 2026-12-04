import crypto from 'crypto';
import fs     from 'fs-extra';
import os     from 'node:os';
import path   from 'path';
import {
    acquireGuardedFileLease,
    acquireGuardedFileLeaseSync,
    CURRENT_PROCESS_STARTED_AT,
    inspectGuardedFileLease,
    inspectGuardedFileLeaseSync,
    isPidAlive,
    isSameNamespaceEpochFresh,
    LIFECYCLE_GUARD_SUFFIX,
    releaseGuardedFileLease,
    releaseGuardedFileLeaseSync,
    renewGuardedFileLease,
    renewGuardedFileLeaseSync,
    toEpochMs as toTimestamp
} from '../../shared/fileLease.mjs';

export {isPidAlive, LIFECYCLE_GUARD_SUFFIX, toTimestamp};

/**
 * @summary Resolves the shared heavy-maintenance lease path without importing Agent OS config.
 *
 * The explicit lease-path override wins and is preserved as caller-owned input for compatibility.
 * Otherwise the caller must inject an absolute orchestrator data directory. Keeping this helper
 * config-free lets subprocess consumers use the primitives without creating a second AiConfig
 * resolution path or deriving placement from the current working directory.
 *
 * @param {Object} options
 * @param {String|null|undefined} [options.leasePath] Explicit lease-file override.
 * @param {String|null|undefined} [options.dataDir] Resolved orchestrator data directory.
 * @returns {String}
 */
export function resolveHeavyMaintenanceLeasePath({leasePath, dataDir} = {}) {
    if (leasePath) return leasePath;

    if (typeof dataDir !== 'string' || !dataDir.trim() || !path.isAbsolute(dataDir)) {
        throw new TypeError(
            'resolveHeavyMaintenanceLeasePath: leasePath or an absolute dataDir is required — inject the resolved ' +
            'AiConfig.orchestrator.dataDir at the AiConfig-aware boundary; this pure primitive carries no cwd-relative default.'
        );
    }

    return path.join(dataDir, 'heavy-maintenance-lease.json');
}

/**
 * @summary Determines whether a persisted heavy-maintenance lease has expired.
 *
 * The stale check is payload-based rather than file-mtime-based so copied or restored state keeps
 * the owning task's declared deadline. Same-namespace checks delegate boot-epoch, reused-PID
 * process-start, and PID-liveness classification to {@link isSameNamespaceEpochFresh};
 * `crossNamespace: true` skips those local checks and evaluates deadline liveness only.
 *
 * @param {Object|null} lease Persisted lease payload.
 * @param {Object} [options]
 * @param {Date|Number|String} [options.now=new Date()] Current time.
 * @param {Function} [options.isPidAlive=isPidAlive] Process liveness probe seam.
 * @param {Number|String} [options.currentPid=process.pid] Current process id seam.
 * @param {Date|Number|String} [options.currentProcessStartedAt] Current process start seam.
 * @param {String} [options.currentBootId=os.hostname()] Current boot discriminator seam.
 * @param {Boolean} [options.crossNamespace=false] True when reading a sibling container's lease across UTS/PID namespaces.
 * @returns {Boolean}
 */
export function isLeaseStale(lease, {
    now                     = new Date(),
    isPidAlive: isPidAliveFn = isPidAlive,
    currentPid              = process.pid,
    currentProcessStartedAt = CURRENT_PROCESS_STARTED_AT,
    currentBootId           = os.hostname(),
    crossNamespace          = false
} = {}) {
    if (!lease || !lease.acquiredAt) {
        return true;
    }

    const acquiredAtMs = toTimestamp(lease.acquiredAt),
          nowMs        = toTimestamp(now);

    // Same-namespace leases check boot epoch, reused-PID process start, and PID liveness before
    // falling through to the wall-clock deadline; cross-namespace readers evaluate deadline only.
    if (!crossNamespace && !isSameNamespaceEpochFresh({
        holderBootId   : lease.bootId,
        holderPid      : lease.pid,
        holderStartedAt: acquiredAtMs,
        currentBootId,
        currentPid,
        currentProcessStartedAt,
        now            : nowMs,
        isAlive        : (Number.isFinite(nowMs) && lease.pid !== undefined && lease.pid !== null && typeof isPidAliveFn === 'function')
            ? isPidAliveFn
            : () => true
    })) {
        return true;
    }

    if (!Number.isFinite(nowMs)) {
        return false;
    }

    const expiresAtMs = lease.expiresAt ? toTimestamp(lease.expiresAt) : NaN;
    if (Number.isFinite(expiresAtMs)) {
        return nowMs >= expiresAtMs;
    }

    const staleAfterMs = Number(lease.staleAfterMs);

    return !Number.isFinite(acquiredAtMs) || !Number.isFinite(staleAfterMs) || nowMs - acquiredAtMs >= staleAfterMs;
}

/**
 * @summary Decides whether a live, long-running heavy-maintenance task should cooperatively yield its lease.
 *
 * Distinct from {@link isLeaseStale}, which governs dead-holder reclamation via
 * `staleAfterMs`: this governs the ACTIVE hold of a *live* task. A long task
 * (e.g. a multi-session summary that loops the whole pending backlog in one
 * hold) polls this between work units; when it returns `true` the task returns
 * early, releasing the single heavy-maintenance lease so an overdue peer (e.g.
 * `dream`, whose window would otherwise arrive hours late) can interleave. The
 * next periodic sweep re-acquires for the remaining work. The mutex stays
 * correct — this only bounds how long one task may monopolize it.
 *
 * Pure + read-only: never mutates the lease or touches the release path. The
 * value of `maxActiveHoldMs` is policy (the fairness Decision Record),
 * supplied by the calling task — this helper is the value-agnostic mechanism.
 *
 * Fail-safe: a falsy/non-positive `maxActiveHoldMs` (the unset knob) returns
 * `false`, so behavior is byte-identical to today until a caller opts in; a
 * missing lease or unparseable timestamp also returns `false` — never abandon
 * work on bad input.
 *
 * @param {Object|null} lease Persisted lease payload (reads `acquiredAt`).
 * @param {Object} [options]
 * @param {Date|Number|String} [options.now=new Date()] Current time.
 * @param {Number} [options.maxActiveHoldMs] Bounded active-hold budget in ms; falsy ⇒ never yields (back-compat).
 * @returns {Boolean} `true` only when the active hold has exceeded `maxActiveHoldMs`.
 */
export function shouldYieldHeavyMaintenanceLease(lease, {now = new Date(), maxActiveHoldMs} = {}) {
    if (!lease || !lease.acquiredAt) {
        return false;
    }

    const maxHoldMs = Number(maxActiveHoldMs);

    if (!Number.isFinite(maxHoldMs) || maxHoldMs <= 0) {
        return false;
    }

    const acquiredAtMs = toTimestamp(lease.acquiredAt);
    const nowMs        = toTimestamp(now);

    if (!Number.isFinite(acquiredAtMs) || !Number.isFinite(nowMs)) {
        return false;
    }

    return nowMs - acquiredAtMs > maxHoldMs;
}

/**
 * @summary Builds the durable diagnostic payload for a heavy-maintenance lease.
 *
 * @param {Object} options
 * @param {String} options.owner Stable owner label.
 * @param {String} [options.reason='manual'] Acquisition reason.
 * @param {Object} [options.metadata={}] Diagnostic metadata.
 * @param {Boolean} [options.kbWriteExclusive=false] Declares KB-write exclusion during the lease window; absent when false.
 * @param {String} [options.leaseId=crypto.randomUUID()] Public observation identifier distinct from the secret release `token`.
 * @param {Number} [options.pid=process.pid] Owning process ID.
 * @param {Number} options.staleAfterMs Stale TTL in ms — REQUIRED; resolved from AiConfig at the boundary (no primitive default).
 * @param {Date|Number|String} [options.now=new Date()] Current time.
 * @param {String} [options.token] Owner release token.
 * @param {String} [options.bootId=os.hostname()] Boot discriminator — the container's hostname is
 *     its container ID, which changes on recreate, so a dead epoch's lease can never read as
 *     belonging to the new boot. Additive: pre-field payloads are unaffected (see isLeaseStale).
 * @returns {Object}
 */
export function buildLeasePayload({
    owner,
    reason           = 'manual',
    metadata         = {},
    kbWriteExclusive = false,
    leaseId          = crypto.randomUUID(),
    pid              = process.pid,
    staleAfterMs,
    now              = new Date(),
    token            = crypto.randomUUID(),
    bootId           = os.hostname()
}) {
    if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
        throw new TypeError('buildLeasePayload: staleAfterMs (positive ms) is required — resolve it from AiConfig.orchestrator.heavyMaintenanceLease.staleAfterMs at the AiConfig-aware boundary; this Neo/Base-free primitive carries no TTL default by design.');
    }

    const acquiredAt = new Date(toTimestamp(now));
    const expiresAt  = new Date(acquiredAt.getTime() + staleAfterMs);

    return {
        owner,
        reason,
        leaseId,
        pid,
        token,
        bootId,
        acquiredAt: acquiredAt.toISOString(),
        staleAfterMs,
        expiresAt : expiresAt.toISOString(),
        ...(kbWriteExclusive === true ? {kbWriteExclusive: true} : {}),
        metadata
    };
}

/**
 * @summary Returns true when a lease payload declares Knowledge Base write exclusion.
 * @param {Object|null|undefined} lease Persisted lease payload.
 * @returns {Boolean}
 */
export function isKbWriteExclusiveLease(lease) {
    return Boolean(lease && lease.kbWriteExclusive === true);
}

function prepareInspectOptions({
    leasePath,
    fsModule       = fs,
    now            = new Date(),
    isPidAlive: isPidAliveFn = isPidAlive,
    crossNamespace = false
} = {}) {
    return {
        leasePath: resolveHeavyMaintenanceLeasePath({leasePath}),
        fsModule,
        isStale  : lease => isLeaseStale(lease, {now, isPidAlive: isPidAliveFn, crossNamespace})
    };
}

function prepareAcquireOptions({
    owner,
    reason           = 'manual',
    metadata         = {},
    kbWriteExclusive = false,
    leaseId,
    leasePath,
    fsModule         = fs,
    now              = new Date(),
    pid              = process.pid,
    staleAfterMs,
    guardStaleAfterMs,
    isPidAlive: isPidAliveFn = isPidAlive,
    token
} = {}) {
    if (!owner) {
        throw new Error('Heavy-maintenance lease owner is required.');
    }

    leasePath = resolveHeavyMaintenanceLeasePath({leasePath});

    return {
        leasePath,
        lease  : buildLeasePayload({
            owner,
            reason,
            metadata,
            kbWriteExclusive,
            leaseId,
            pid,
            staleAfterMs,
            now,
            token
        }),
        fsModule,
        guardStaleAfterMs,
        isStale: lease => isLeaseStale(lease, {now, isPidAlive: isPidAliveFn})
    };
}

function prepareTokenOptions({
    token,
    leasePath,
    fsModule  = fs,
    now       = new Date(),
    guardStaleAfterMs,
    isPidAlive: isPidAliveFn = isPidAlive
} = {}, action) {
    if (!token) {
        throw new Error(`Heavy-maintenance lease token is required for ${action}.`);
    }

    return {
        leasePath       : resolveHeavyMaintenanceLeasePath({leasePath}),
        token,
        fsModule,
        guardStaleAfterMs,
        isStale         : lease => isLeaseStale(lease, {now, isPidAlive: isPidAliveFn}),
        guardErrorPrefix: `Heavy-maintenance lease ${action}`
    };
}

function prepareRenewOptions(options = {}, fnName) {
    const base = prepareTokenOptions(options, 'renewal');
    const {staleAfterMs, now = new Date()} = options;

    if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
        throw new TypeError(`${fnName}: staleAfterMs (positive ms) is required — resolve it from AiConfig at the boundary; this Neo/Base-free primitive carries no TTL default by design.`);
    }

    return {
        ...base,
        fsync            : true,
        buildRenewedLease: currentLease => {
            const nowMs = toTimestamp(now);
            return {
                ...currentLease,
                staleAfterMs,
                renewedAt: new Date(nowMs).toISOString(),
                expiresAt: new Date(nowMs + staleAfterMs).toISOString()
            };
        }
    };
}

/**
 * @summary Reads and classifies the current heavy-maintenance lease file.
 * @param {Object} [options]
 * @param {String} options.leasePath Lease file path.
 * @param {Object} [options.fsModule=fs] File-system implementation seam.
 * @param {Date|Number|String} [options.now=new Date()] Current time.
 * @param {Function} [options.isPidAlive=isPidAlive] Process liveness probe seam.
 * @param {Boolean} [options.crossNamespace=false] True when inspecting across container UTS/PID namespaces.
 * @returns {Promise<Object>}
 */
export async function inspectHeavyMaintenanceLease(options = {}) {
    return inspectGuardedFileLease(prepareInspectOptions(options));
}

/**
 * @summary Synchronous overload of {@link inspectHeavyMaintenanceLease}.
 * @param {Object} [options] See {@link inspectHeavyMaintenanceLease}.
 * @returns {Object}
 */
export function inspectHeavyMaintenanceLeaseSync(options = {}) {
    return inspectGuardedFileLeaseSync(prepareInspectOptions(options));
}

/**
 * @summary Synchronous overload of {@link acquireHeavyMaintenanceLease}.
 * @param {Object} options See {@link acquireHeavyMaintenanceLease}.
 * @returns {Object}
 */
export function acquireHeavyMaintenanceLeaseSync(options = {}) {
    return acquireGuardedFileLeaseSync(prepareAcquireOptions(options));
}

/**
 * @summary Synchronous overload of {@link releaseHeavyMaintenanceLease}.
 * @param {Object} options See {@link releaseHeavyMaintenanceLease}.
 * @returns {Object}
 */
export function releaseHeavyMaintenanceLeaseSync(options = {}) {
    return releaseGuardedFileLeaseSync(prepareTokenOptions(options, 'release'));
}

/**
 * @summary Synchronous overload of {@link renewHeavyMaintenanceLease}.
 * @param {Object} options See {@link renewHeavyMaintenanceLease}.
 * @returns {Object}
 */
export function renewHeavyMaintenanceLeaseSync(options = {}) {
    return renewGuardedFileLeaseSync(prepareRenewOptions(options, 'renewHeavyMaintenanceLeaseSync'));
}

/**
 * @summary Attempts to acquire the shared Agent OS heavy-maintenance lease.
 * @param {Object} options Lease acquisition options (`owner`, `leasePath`, `staleAfterMs`, `reason`, `metadata`, `kbWriteExclusive`, `leaseId`, `fsModule`, `now`, `pid`, `guardStaleAfterMs`, `isPidAlive`, `token`).
 * @returns {Promise<Object>}
 */
export async function acquireHeavyMaintenanceLease(options = {}) {
    return acquireGuardedFileLease(prepareAcquireOptions(options));
}

/**
 * @summary Releases the shared heavy-maintenance lease when the token matches.
 * @param {Object} options Lease release options (`token`, `leasePath`, `fsModule`, `now`, `guardStaleAfterMs`, `isPidAlive`).
 * @returns {Promise<Object>}
 */
export async function releaseHeavyMaintenanceLease(options = {}) {
    return releaseGuardedFileLease(prepareTokenOptions(options, 'release'));
}

/**
 * @summary Extends the current owner's lease deadline without changing ownership.
 * @param {Object} options Lease renewal options (`token`, `staleAfterMs`, `leasePath`, `fsModule`, `now`, `guardStaleAfterMs`, `isPidAlive`).
 * @returns {Promise<Object>}
 */
export async function renewHeavyMaintenanceLease(options = {}) {
    return renewGuardedFileLease(prepareRenewOptions(options, 'renewHeavyMaintenanceLease'));
}

/**
 * @summary Runs a task while holding the heavy-maintenance lease.
 *
 * Acquires the lease, runs `task` with the acquisition descriptor, then releases
 * the lease in a `finally` block — guaranteeing release even on task failure.
 * On `held` (lease already owned by another maintenance lane), returns the
 * acquisition descriptor without running the task — caller decides whether to
 * defer-exit or retry.
 *
 * ## ⚠️  Release-timing semantics (consumer-side correctness invariant)
 *
 * The lease is released in **this helper's own `finally` block** (the one that
 * wraps the `task` invocation below and calls `releaseHeavyMaintenanceLease`).
 * JavaScript await semantics guarantee the following ordering for the
 * `await withHeavyMaintenanceLease(...)` call site:
 *
 *   1. `task` body runs to completion (return OR throw)
 *   2. `task`'s own `finally` blocks run (if any)
 *   3. THIS helper's `finally` runs → `releaseHeavyMaintenanceLease` removes the lease file
 *   4. THIS helper's returned promise settles
 *   5. Caller's code AFTER `await withHeavyMaintenanceLease(...)` executes
 *
 * **Consequence:** any side effect placed in step 5 runs **OUTSIDE the lease window**.
 * If the side effect must be substrate-protected (Chroma write, SQLite mutation,
 * Memory Core graph edit, file lock, etc.), it MUST be inside the task — typically
 * inside the task's own `finally` so it runs regardless of task success/failure.
 *
 * This release-timing trap is the durable consumer-side invariant for callers that
 * need protected substrate mutation inside the lease window.
 *
 * ### ✅ Right shape — substrate mutation INSIDE the lease window
 *
 * ```js
 * await withHeavyMaintenanceLease(async () => {
 *     try {
 *         await runHeavyWork(); // primary task
 *     } finally {
 *         // Runs in step 2 above — lease still held.
 *         GraphService.decayGlobalTopology();
 *     }
 * }, {owner: 'sandman', reason: 'manual-cli'});
 * ```
 *
 * ### ❌ Wrong shape — substrate mutation AFTER the await runs OUTSIDE the lease
 *
 * ```js
 * await withHeavyMaintenanceLease(async () => {
 *     await runHeavyWork();
 * }, {owner: 'sandman', reason: 'manual-cli'});
 *
 * // BUG: lease was released in step 3 above; this graph mutation runs unprotected.
 * GraphService.decayGlobalTopology();
 * ```
 *
 * Canonical consumer reference: `ai/scripts/runners/runSandman.mjs`, which
 * delegates to `DreamService.executeRemCycle()` while the lease is still held.
 *
 * ## Returned shape (what callers of `await withHeavyMaintenanceLease(...)` see)
 *
 * The wrapper normalizes acquisition outcomes into ONE of these two shapes:
 *
 * | `status`      | `acquired` | `result` field    | Meaning                                                                      |
 * |---------------|------------|-------------------|------------------------------------------------------------------------------|
 * | `'completed'` | `true`     | the task's return | Lease acquired (including after stale/malformed recovery); task ran to completion (success or graceful-return). |
 * | `'inherited'` | `false`    | the task's return | Inherited via matching env-var token; lease was acquired by a parent process; task ran to completion. |
 * | `'held'`      | `false`    | absent            | Another active owner holds the lease; task NOT executed. `lease` carries that owner's descriptor. |
 *
 * Note: when `acquireHeavyMaintenanceLease` returns a non-`'acquired'` non-`'held'`
 * acquisition descriptor (e.g., an `'unreadable'` IO-failure shape — theoretical
 * edge case), the wrapper passes it through unchanged. Task exceptions propagate;
 * release still fires from the wrapper's `finally` (unless inherited).
 *
 * ### Acquisition descriptor passed to `task` (separate surface)
 *
 * The acquisition descriptor passed into `task(acquisition)` exposes internal
 * recovery telemetry NOT visible in the wrapper's return:
 *
 * | `acquisition.status`          | `previousStatus` | When it fires                                                |
 * |-------------------------------|------------------|--------------------------------------------------------------|
 * | `'acquired'`                  | absent           | Clean acquisition on a previously-missing lease.            |
 * | `'acquired-after-stale'`      | `'stale'`        | Prior owner's TTL expired; replaced atomically.             |
 * | `'acquired-after-malformed'`  | `'malformed'`    | Prior lease file was unparseable; replaced atomically.      |
 * | `'inherited'`                 | absent           | Clean inheritance of active parent lease.                   |
 *
 * Inspect `acquisition.previousStatus` inside `task` if you need to log/alert
 * on stale-recovery telemetry. From the wrapper-caller's perspective, all three
 * cases normalize to `{status: 'completed', acquired: true, ...}` (or inherited).
 *
 * EXCEPTION — the stale **inherited-token** case is the one recovery signal that IS
 * surfaced to the wrapper-caller (as `previousStatus: 'inherited-token-stale'` on the
 * return, per @returns below). A lost inheritance must never be misread as success, so
 * unlike the internal stale/malformed recovery above it is promoted to a first-class
 * return marker — not internal-only telemetry.
 *
 * @param {Function} task Async task to execute when the lease is acquired. Receives the acquisition descriptor as its single argument (`{status, acquired, lease}`).
 * @param {Object} options Lease acquisition options forwarded to `acquireHeavyMaintenanceLease` (owner, reason, metadata, leasePath, staleAfterMs, pid, token, fsModule, now).
 * @param {String} [options.leasePath] Explicit lease-file path. Required for this config-free primitive; config-aware callers resolve it from the active orchestrator `dataDir`.
 * @param {Function} [options.onInheritedTokenStale] Observability hook fired once when this child inherited a token (`NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN`) but the live lease no longer carries it (the parent released before the child checked). Default: a stderr warn (`warnInheritedTokenStale`) — a deliberately loud default, because per-caller wiring across the 6+ maintenance callers is the exact discipline whose lapse caused the original silent-skip regression; override with a no-op for silence. The deferral is ALSO surfaced structurally via the `previousStatus` return marker below, independent of this hook.
 * @returns {Promise<Object>} `{status, acquired, lease, result}` on completion; `{status: 'held', acquired: false, lease}` on contention. When a set inherited token was found stale, the return additionally carries `previousStatus: 'inherited-token-stale'` (on either the held or completed shape) — the structural guarantee that a lost-inheritance deferral can never be misread as an ordinary success.
 * @see acquireHeavyMaintenanceLease
 * @see releaseHeavyMaintenanceLease
 * @see ai/scripts/runners/runSandman.mjs — canonical consumer pattern
 */
export async function withHeavyMaintenanceLease(task, options = {}) {
    const inheritedToken      = process.env.NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN;
    let   inheritedTokenStale = false;

    if (inheritedToken) {
        const current = await inspectHeavyMaintenanceLease({
            leasePath : options.leasePath,
            fsModule  : options.fsModule,
            now       : options.now,
            isPidAlive: options.isPidAlive
        });

        if (current.active && current.lease && current.lease.token === inheritedToken) {
            if (options.kbWriteExclusive === true && !isKbWriteExclusiveLease(current.lease)) {
                throw new Error(
                    'withHeavyMaintenanceLease: inherited lease does not declare kbWriteExclusive: true; refusing to run KB-write-exclusive work under a non-exclusive parent lease.'
                );
            }

            const acquisition = {status: 'inherited', acquired: false, lease: current.lease};
            return {
                status  : 'inherited',
                acquired: false,
                lease   : current.lease,
                result  : await task(acquisition)
            };
        }

        // Inherited token set but STALE: the parent released its lease before this child checked. The
        // child was approved to run under inheritance, so the fall-through below must never be a silent
        // skip — a 'held' result masked as "completed" is what stalled kb-sync embedding for days.
        // Surface it (hook + a distinct previousStatus) so callers can never mistake an inherited-but-lost
        // deferral for success. The acquire-or-defer itself is unchanged — the mutex is preserved.
        // The hook DEFAULTS to a loud stderr warn (not a no-op): with 6+ maintenance callers, a no-op
        // default + per-caller opt-in is the fragile discipline whose lapse caused the original silent-skip
        // regression — loud-by-default is the safer floor. The `previousStatus` return marker is the
        // hook-independent structural guarantee.
        inheritedTokenStale = true;
        (options.onInheritedTokenStale ?? warnInheritedTokenStale)({inheritedToken, current});
    }

    const acquisition = await acquireHeavyMaintenanceLease(options);

    if (!acquisition.acquired) {
        return inheritedTokenStale ? {...acquisition, previousStatus: 'inherited-token-stale'} : acquisition;
    }

    try {
        return {
            status  : 'completed',
            acquired: true,
            lease   : acquisition.lease,
            ...(inheritedTokenStale && {previousStatus: 'inherited-token-stale'}),
            result: await task(acquisition)
        };
    } finally {
        await releaseHeavyMaintenanceLease({
            token     : acquisition.lease.token,
            leasePath : options.leasePath,
            fsModule  : options.fsModule,
            now       : options.now,
            isPidAlive: options.isPidAlive
        });
    }
}

/**
 * @summary Default observability for a stale inherited heavy-maintenance lease token.
 *
 * Fires when a child was spawned with `NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN` but the live lease
 * no longer carries that token (the parent released it before the child checked). The child was approved
 * to run under inheritance; without this signal the subsequent acquire-or-defer can end in a silent skip
 * masked as "completed". Override via `options.onInheritedTokenStale` (tests inject a spy).
 *
 * @param {Object} info
 * @param {String} info.inheritedToken The stale token the child inherited.
 * @param {Object} info.current Current lease inspection result.
 * @returns {void}
 */
function warnInheritedTokenStale({inheritedToken, current}) {
    console.warn(
        '[HeavyMaintenanceLeaseService] inherited lease token is stale (parent released before child ' +
        'checked) — falling through to self-acquire; a deferral here is observable, not a silent skip. ' +
        `tokenPrefix=${String(inheritedToken).slice(0, 8)} currentOwner=${current?.lease?.owner ?? 'none'} ` +
        `currentStatus=${current?.status ?? 'none'}`
    );
}
