import crypto                from 'node:crypto';
import fs                    from 'node:fs';
import path                  from 'node:path';
import AiConfig              from '../../../config.mjs';
import {writeFileAtomicSync} from '../../shared/atomicFileWrite.mjs';
import SeatService, {
    isNonEmptyString,
    isPlainObject
}                                 from './SeatService.mjs';
import {
    formatPermissionPrompt,
    normalizePermissionOptions,
    pickRejectionOption
}                                 from './permissionFormatting.mjs';
import {redactValue}              from './transcriptParts.mjs';

const
    FILE_MODE              = 0o600,
    STORE_FILE             = 'acp-permissions.json',
    STORE_SCHEMA           = 1,
    FORGED_PROVENANCE_KEYS = new Set([
        'actor', 'admittedPrincipal', 'decidedAt', 'decidedBy', 'from',
        'operatorPrincipal', 'ownerPrincipal', 'principal', 'provenance',
        'subject', 'viewer', 'viewerIdentity', 'who'
    ]);

/**
 * @summary Checks whether `params` carries any caller-supplied provenance or identity field that
 * must come exclusively from Fleet transport admission.
 * @param {Object} params
 * @returns {Boolean}
 * @private
 */
function hasForgedProvenanceKey(params) {
    return isPlainObject(params) && Object.keys(params).some(key => FORGED_PROVENANCE_KEYS.has(key))
}

/**
 * @summary Returns a frozen resolved-history record with `asked.details` omitted so persisted
 * history never retains large tool-call payloads after settlement.
 * @param {Object} record
 * @returns {Object}
 * @private
 */
function omitResolvedDetails(record) {
    if (!record?.asked || typeof record.asked !== 'object' || !Object.hasOwn(record.asked, 'details')) {
        return Object.freeze({...record})
    }

    const {details: _omitted, ...askedWithoutDetails} = record.asked;

    return Object.freeze({
        ...record,
        asked: Object.freeze(askedWithoutDetails)
    })
}

/**
 * @summary Observable Fleet permission queue across all ACP seats.
 *
 * Holds pending `session/request_permission` questions across seats, persists the waiting queue
 * atomically to `acp-permissions.json` in the Fleet data root, routes viewer answers strictly under
 * a server-stamped admission ({@link #decidesForSeat}), and enforces first-answer-wins settlement
 * so a second caller learns what was decided and by whom.
 *
 * An open permission lives only for its running turn: when a new host process loads
 * persisted waiting records whose agent pipes no longer exist, it reconciles them immediately as
 * `gone` (`reason: 'host-restarted'`) so late callers get a truthful fallback rather than a ghost
 * entry. Optional per-seat `timeoutMs` automatically refuses with `reject_once` (never `allow_*`);
 * the default is to wait indefinitely. An empty `ruleEvaluator` hook allows future rule engines to
 * answer before a question enters the human queue.
 *
 * Events:
 * - `requestOpen`: `{request, seatId, waitingCount}`
 * - `requestClosed`: `{asked, decidedAt, decidedBy, option, optionId, outcome, reason, request, requestId, seatId, status, waitingCount}`
 * @class Neo.ai.services.fleet.acp.PermissionService
 * @extends Neo.ai.services.fleet.acp.SeatService
 * @singleton
 */
class PermissionService extends SeatService {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.PermissionService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.PermissionService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Instance-local Fleet data-root override for isolated tests. Production leaves this `null`
         * and reads `AiConfig.fleet.dataDir` at the use site.
         * @member {String|null} dataDir=null
         */
        dataDir: null,
        /**
         * Maximum recently settled permission decisions retained in memory and on disk so late
         * callers hear what was decided and by whom.
         * @member {Number} maxResolvedHistory=256
         */
        maxResolvedHistory: 256,
        /**
         * Optional rule hook evaluated before queuing a question for a person:
         * `(request) => ({optionId, decidedBy?, reason?}) | null | Promise<...>`. Empty by default.
         * @member {Function|null} ruleEvaluator=null
         */
        ruleEvaluator: null
    }

    /**
     * Monotonic insertion counter used to preserve oldest-first ordering within identical timestamps.
     * @member {Number} nextOrder=0
     * @protected
     */
    nextOrder = 0
    /**
     * Active waiting permission requests keyed by `requestId`.
     * @member {Map<String, Object>} pending
     * @protected
     */
    pending = new Map()
    /**
     * Bounded history of settled/cancelled/timed-out/gone permission requests keyed by `requestId`.
     * @member {Map<String, Object>} resolved
     * @protected
     */
    resolved = new Map()
    /**
     * Whether persisted disk state has been loaded and reconciled for this instance.
     * @member {Boolean} storeLoaded=false
     * @protected
     */
    storeLoaded = false

    /**
     * @summary Answers one waiting ACP permission request for whoever may decide for its seat.
     * Checks caller validity, admission/seat authority, prior settlement, and offered option lookup
     * first (in that order). A one-time refusal settles immediately only when `optionId` matches a
     * single unambiguous option of kind `'reject_once'`; duplicate `optionId`s and every other
     * offered option (`allow_once`, `allow_always`, `reject_always`, or any unknown kind) require
     * `confirmed: true`, otherwise leaving the request pending and returning
     * `status: 'confirmation-required'` with the formatted `asked` payload and resolved `option`.
     * First confirmed answer wins synchronously; any later answer receives what was decided and by
     * whom. Whom {@link #decidesForSeat} refuses learns no prior outcome or question text and changes
     * nothing in the queue.
     * @param {Object}      [params={}]
     * @param {Boolean}     [params.confirmed=false] Explicit person confirmation required for any option other than an unambiguous `reject_once`.
     * @param {String}       params.optionId         One of the offered option IDs on the waiting request.
     * @param {String}       params.requestId        Identifier returned by {@link #listPermissionRequests}.
     * @param {Object|null} [admission=null]         Server-stamped, see {@link #actorOf}.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Object}
     */
    answerPermission(params={}, admission=null, {registry=null}={}) {
        let me = this;

        me.ensureLoaded();

        if (!isPlainObject(params) || hasForgedProvenanceKey(params)) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {confirmed, optionId, requestId} = params;

        if (!isNonEmptyString(requestId) || !isNonEmptyString(optionId)) {
            return {ok: false, reason: 'requestId and optionId must be non-empty strings', status: 'rejected'}
        }

        if (confirmed !== undefined && typeof confirmed !== 'boolean') {
            return {ok: false, reason: 'confirmed must be a boolean', status: 'rejected'}
        }

        const
            id       = requestId.trim(),
            choiceId = optionId.trim();

        if (!me.actorOf(admission)) {
            return {ok: false, reason: 'no-principal', requestId: id, status: 'refused'}
        }

        const
            pendingEntry  = me.pending.get(id),
            resolvedEntry = pendingEntry ? null : me.resolved.get(id);

        if (!pendingEntry && !resolvedEntry) {
            return {ok: false, reason: 'unknown-request', requestId: id, status: 'gone'}
        }

        const
            seatId = pendingEntry ? pendingEntry.request.seatId : resolvedEntry.seatId,
            auth   = me.decidesForSeat(admission, seatId, registry);

        if (!auth.ok) {
            return {ok: false, reason: auth.reason, requestId: id, status: 'refused'}
        }

        if (resolvedEntry) {
            return {
                decidedAt: resolvedEntry.decidedAt,
                decidedBy: resolvedEntry.decidedBy,
                ok       : false,
                option   : resolvedEntry.option,
                optionId : resolvedEntry.optionId,
                reason   : resolvedEntry.reason,
                requestId: id,
                seatId   : resolvedEntry.seatId,
                status   : resolvedEntry.status === 'answered' ? 'already-answered' : resolvedEntry.status
            }
        }

        const matchingOptions = pendingEntry.request.options.filter(item => item.optionId === choiceId);

        if (!matchingOptions.length) {
            return {ok: false, reason: 'invalid-option', requestId: id, seatId, status: 'rejected'}
        }

        const
            isDuplicateOptionId = matchingOptions.length > 1,
            option              = isDuplicateOptionId
                ? (matchingOptions.find(item => item.kind !== 'reject_once') ?? matchingOptions[0])
                : matchingOptions[0];

        if ((isDuplicateOptionId || option.kind !== 'reject_once') && confirmed !== true) {
            return {
                asked               : pendingEntry.request.asked,
                ok                  : false,
                option,
                reason              : 'confirmation-required',
                requestId           : id,
                requiresConfirmation: true,
                seatId,
                status              : 'confirmation-required'
            }
        }

        const settled = me.settlePending(id, {
            decidedBy             : auth.actor,
            option,
            reason                : 'viewer-answered',
            rollbackOnPersistError: true,
            status                : 'answered'
        });

        return {
            asked    : settled.asked,
            decidedAt: settled.decidedAt,
            decidedBy: settled.decidedBy,
            ok       : true,
            option   : settled.option,
            optionId : settled.optionId,
            requestId: id,
            seatId   : settled.seatId,
            status   : 'answered'
        }
    }

    /**
     * @summary Builds a `Seat#permissionFn` bound to this service for one ACP seat.
     * @param {Object}                 options
     * @param {Neo.ai.services.fleet.acp.Seat|null} [options.seat=null]
     * @param {String}                 options.seatId
     * @param {Number|null}            [options.timeoutMs=null]
     * @returns {Function}
     */
    createPermissionHandler({seat=null, seatId, timeoutMs=null}) {
        let me = this;

        return (params, {signal, turnSignal}={}) => me.requestPermission({
            options   : params?.options ?? [],
            seat,
            seatId,
            sessionId : params?.sessionId ?? seat?.sessionId ?? null,
            signal,
            timeoutMs : timeoutMs ?? seat?.permissionTimeoutMs ?? null,
            toolCall  : params?.toolCall ?? null,
            turnSignal: turnSignal ?? null
        })
    }

    /**
     * @summary Clears an entry's timer and listener cleanup hooks without throwing.
     * @param {Object} entry
     * @protected
     */
    cleanupEntry(entry) {
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = null
        }

        for (const fn of entry.cleanup) {
            try {
                fn()
            } catch {
                // Listener already removed
            }
        }

        entry.cleanup = []
    }

    /**
     * @summary Clears all active timers and settles any waiting requests as gone before destroying.
     * @param {...*} args
     */
    destroy(...args) {
        let me = this;

        for (const requestId of [...me.pending.keys()]) {
            me.settlePending(requestId, {
                decidedBy: 'system:shutdown',
                option   : null,
                persist  : false,
                reason   : 'service-destroyed',
                status   : 'gone'
            })
        }

        super.destroy(...args)
    }

    /**
     * @summary Loads and reconciles any persisted permission state once before reading or mutating.
     * Any entry left in `pending` from a prior host process is reconciled as `gone`
     * (`reason: 'host-restarted'`) because its agent process and pipe no longer exist.
     * @returns {void}
     */
    ensureLoaded() {
        let me = this;

        if (me.storeLoaded) return;

        me.storeLoaded = true;

        const storePath = me.getStorePath();

        if (!storePath || !fs.existsSync(storePath)) return;

        let parsed;

        try {
            parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
        } catch {
            return
        }

        if (!isPlainObject(parsed) || parsed.schema !== STORE_SCHEMA) return;

        const
            now        = new Date().toISOString(),
            priorQueue = Array.isArray(parsed.pending) ? parsed.pending : [],
            priorDone  = Array.isArray(parsed.resolved) ? parsed.resolved : [];

        for (const item of priorDone) {
            if (isNonEmptyString(item?.requestId) && isNonEmptyString(item?.seatId)) {
                me.recordResolved(item)
            }
        }

        let reconciled = false;

        for (const orphan of priorQueue) {
            if (!isNonEmptyString(orphan?.requestId) || !isNonEmptyString(orphan?.seatId)) continue;

            reconciled = true;
            me.recordResolved({
                asked    : orphan.asked ?? null,
                decidedAt: now,
                decidedBy: 'system:host-restart',
                option   : null,
                optionId : null,
                outcome  : 'cancelled',
                reason   : 'host-restarted',
                requestId: orphan.requestId,
                seatId   : orphan.seatId,
                sessionId: orphan.sessionId ?? null,
                since    : orphan.since ?? null,
                status   : 'gone'
            })
        }

        if (reconciled) {
            me.persist()
        }
    }

    /**
     * @summary Resolves the active Fleet data root, reading `AiConfig.fleet.dataDir` at the use site
     * unless an instance-local test override is configured.
     * @returns {String|null}
     */
    getDataDir() {
        return this.dataDir ?? AiConfig.fleet.dataDir
    }

    /**
     * @summary Resolves the on-disk path of the permission queue store (`acp-permissions.json`).
     * @returns {String|null}
     */
    getStorePath() {
        const dir = this.getDataDir();

        return isNonEmptyString(dir) ? path.join(dir, STORE_FILE) : null
    }

    /**
     * @summary Returns the count of currently waiting permission questions for `seatId`.
     * @param {String} seatId
     * @returns {Number}
     */
    getWaitingCount(seatId) {
        let count = 0;

        for (const entry of this.pending.values()) {
            if (entry.request.seatId === seatId) count++
        }

        return count
    }

    /**
     * @summary Lists currently waiting permission requests across all seats the admitted viewer may
     * decide for, ordered oldest first.
     * @param {Object}      [params={}]
     * @param {String}      [params.seatId] Optional filter narrowing to one of those seats.
     * @param {Object|null} [admission=null] Server-stamped, see {@link #actorOf}.
     * @returns {{count: Number, ok: Boolean, reason?: String, requests: Object[], status?: String}}
     */
    listPermissionRequests(params={}, admission=null, {registry=null}={}) {
        let me = this;

        me.ensureLoaded();

        if (!isPlainObject(params) || hasForgedProvenanceKey(params)) {
            return {count: 0, ok: false, reason: 'invalid-params', requests: [], status: 'rejected'}
        }

        const seatFilter = isNonEmptyString(params.seatId) ? params.seatId.trim() : null;

        if (!me.actorOf(admission)) {
            return {count: 0, ok: false, reason: 'no-principal', requests: [], status: 'refused'}
        }

        if (seatFilter) {
            const auth = me.decidesForSeat(admission, seatFilter, registry);

            if (!auth.ok) {
                return {count: 0, ok: false, reason: auth.reason, requests: [], status: 'refused'}
            }
        }

        const requests = [...me.pending.values()]
            .filter(entry => {
                if (seatFilter && entry.request.seatId !== seatFilter) return false;

                return me.decidesForSeat(admission, entry.request.seatId, registry).ok
            })
            .sort((a, b) => a.request.since.localeCompare(b.request.since) || a.order - b.order)
            .map(entry => entry.request);

        return {
            count: requests.length,
            ok   : true,
            requests
        }
    }

    /**
     * @summary Atomically persists the waiting queue and bounded resolved history to disk (`0o600`),
     * redacting any credential strings before writing.
     * @protected
     */
    persist() {
        let me        = this,
            storePath = me.getStorePath();

        if (!storePath) return;

        const payload = redactValue({
            pending : [...me.pending.values()]
                .sort((a, b) => a.order - b.order)
                .map(entry => entry.request),
            resolved: [...me.resolved.values()],
            schema  : STORE_SCHEMA
        });

        writeFileAtomicSync(storePath, JSON.stringify(payload, null, 2), {mode: FILE_MODE})
    }

    /**
     * @summary Stores a settled decision in the bounded resolved-history map (omitting `asked.details`
     * so resolved persistence stays small), evicting the oldest entry when `maxResolvedHistory` is
     * exceeded.
     * @param {Object} record
     * @protected
     */
    recordResolved(record) {
        let me = this;

        me.resolved.delete(record.requestId);
        me.resolved.set(record.requestId, omitResolvedDetails(record));

        const max = Math.max(1, me.maxResolvedHistory ?? 256);

        while (me.resolved.size > max) {
            const oldestKey = me.resolved.keys().next().value;

            me.resolved.delete(oldestKey)
        }
    }

    /**
     * @summary Registers an incoming ACP permission question, evaluates any installed rule hook
     * first, and otherwise queues it on disk until an authorized viewer answers, the turn cancels,
     * the agent exits, or the optional seat timeout expires.
     * @param {Object}      options
     * @param {Object[]}    [options.options=[]]
     * @param {Neo.ai.services.fleet.acp.Seat|null} [options.seat=null]
     * @param {String}      options.seatId
     * @param {String|null} [options.sessionId=null]
     * @param {AbortSignal|null} [options.signal=null]
     * @param {Number|null} [options.timeoutMs=null]
     * @param {Object|null} [options.toolCall=null]
     * @returns {Promise<Object>} Settled decision `{asked, decidedAt, decidedBy, option, optionId, outcome, reason, requestId}`.
     */
    async requestPermission({
        options    = [],
        seat       = null,
        seatId,
        sessionId  = null,
        signal     = null,
        timeoutMs  = null,
        toolCall   = null,
        turnSignal = null
    }={}) {
        let me = this;

        if (!isNonEmptyString(seatId)) {
            throw new TypeError('PermissionService#requestPermission requires a non-empty seatId')
        }

        me.ensureLoaded();

        const
            scrubbedOptions  = Array.isArray(options)
                ? options.map(item => (
                    item && typeof item === 'object'
                        ? {...item, ...(typeof item.name === 'string' ? {name: redactValue(item.name)} : {})}
                        : item
                ))
                : [],
            asked             = formatPermissionPrompt(toolCall),
            normalizedOptions = normalizePermissionOptions(scrubbedOptions),
            requestId         = `perm-${crypto.randomUUID()}`,
            since             = new Date().toISOString(),
            effectiveTimeout  = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null,
            request           = Object.freeze({
                asked,
                command            : asked.command,
                hasHiddenCharacters: asked.hasHiddenCharacters,
                hiddenCodePoints   : asked.hiddenCodePoints,
                kind               : asked.kind,
                options            : normalizedOptions,
                paths              : asked.paths,
                requestId,
                seatId             : seatId.trim(),
                sessionId          : sessionId ?? null,
                since,
                summary            : asked.summary,
                timeoutMs          : effectiveTimeout,
                toolCallId         : typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : null
            });

        if (typeof me.ruleEvaluator === 'function') {
            let ruleDecision = null;

            try {
                ruleDecision = await me.ruleEvaluator(request)
            } catch {
                ruleDecision = null
            }

            if (signal?.aborted) {
                return me.recordImmediateClose(request, {
                    decidedBy: 'system:cancelled',
                    option   : null,
                    reason   : 'turn-cancelled',
                    status   : 'cancelled'
                })
            }

            if (ruleDecision && isNonEmptyString(ruleDecision.optionId)) {
                const
                    targetId = ruleDecision.optionId.trim(),
                    matches  = normalizedOptions.filter(item => item.optionId === targetId);

                if (matches.length === 1) {
                    return me.recordImmediateClose(request, {
                        decidedBy: isNonEmptyString(ruleDecision.decidedBy) ? ruleDecision.decidedBy.trim() : 'rule',
                        option   : matches[0],
                        reason   : isNonEmptyString(ruleDecision.reason) ? ruleDecision.reason.trim() : 'rule-matched',
                        status   : 'answered'
                    })
                }
            }
        }

        if (signal?.aborted) {
            return me.recordImmediateClose(request, {
                decidedBy: 'system:cancelled',
                option   : null,
                reason   : 'turn-cancelled',
                status   : 'cancelled'
            })
        }

        const
            deferred = Promise.withResolvers(),
            entry    = {
                cleanup: [],
                order  : ++me.nextOrder,
                request,
                resolve: deferred.resolve,
                seat,
                timer  : null
            };

        if (signal) {
            const onAbort = () => {
                const
                    cancelledByTurn = Boolean(turnSignal?.aborted),
                    seatGone        = !cancelledByTurn && (
                        Boolean(seat && (!seat.child || seat.ending || seat.connection?.closeReason || seat.state === 'failed' || seat.state === 'stopped')) ||
                        Boolean(turnSignal)
                    );

                me.settlePending(requestId, {
                    decidedBy: seatGone ? 'system:seat-exit' : 'system:cancelled',
                    option   : null,
                    reason   : seatGone ? 'seat-exited' : 'turn-cancelled',
                    status   : seatGone ? 'gone' : 'cancelled'
                })
            };

            signal.addEventListener('abort', onAbort, {once: true});
            entry.cleanup.push(() => signal.removeEventListener('abort', onAbort))
        }

        if (seat && typeof seat.observeConfig === 'function') {
            const unobserve = seat.observeConfig(seat, 'state', value => {
                if (value === 'failed' || value === 'stopped') {
                    me.settlePending(requestId, {
                        decidedBy: 'system:seat-exit',
                        option   : null,
                        reason   : 'seat-exited',
                        status   : 'gone'
                    })
                }
            });

            if (typeof unobserve === 'function') {
                entry.cleanup.push(unobserve)
            }
        }

        if (effectiveTimeout !== null) {
            entry.timer = setTimeout(() => {
                me.settlePending(requestId, {
                    decidedBy: 'system:timeout',
                    option   : pickRejectionOption(normalizedOptions),
                    reason   : 'permission-timeout',
                    status   : 'timed-out'
                })
            }, effectiveTimeout);

            entry.timer.unref?.()
        }

        me.pending.set(requestId, entry);

        try {
            me.persist()
        } catch (error) {
            me.pending.delete(requestId);
            me.cleanupEntry(entry);
            throw error
        }

        me.isDestroyed || me.fire('requestOpen', {
            request,
            seatId      : request.seatId,
            waitingCount: me.getWaitingCount(request.seatId)
        });

        return deferred.promise
    }

    /**
     * @summary Records and emits a decision that settled immediately (via rule hook or pre-aborted
     * signal) without entering the waiting queue.
     * @param {Object} request
     * @param {Object} settlement
     * @returns {Object}
     * @protected
     */
    recordImmediateClose(request, {decidedBy, option, reason, status}) {
        let me            = this,
            decidedAt     = new Date().toISOString(),
            outcome       = option ? 'selected' : 'cancelled',
            priorResolved = new Map(me.resolved),
            record        = Object.freeze({
                asked    : request.asked,
                decidedAt,
                decidedBy,
                option   : option ?? null,
                optionId : option?.optionId ?? null,
                outcome,
                reason,
                requestId: request.requestId,
                seatId   : request.seatId,
                sessionId: request.sessionId,
                since    : request.since,
                status
            });

        me.recordResolved(record);

        try {
            me.persist()
        } catch (error) {
            me.resolved = priorResolved;
            throw error
        }

        me.isDestroyed || me.fire('requestClosed', {
            ...record,
            request,
            waitingCount: me.getWaitingCount(request.seatId)
        });

        return record
    }

    /**
     * @summary Resets in-memory state (for focused unit tests isolating singleton instances).
     */
    resetForTests() {
        let me = this;

        for (const requestId of [...me.pending.keys()]) {
            me.settlePending(requestId, {
                decidedBy: 'system:reset',
                option   : null,
                persist  : false,
                reason   : 'test-reset',
                status   : 'gone'
            })
        }

        me.resolved.clear();
        me.nextOrder   = 0;
        me.storeLoaded = false
    }

    /**
     * @summary Atomically removes a pending request, persists the closed decision, cleans up
     * timers/listeners, fires `requestClosed`, and resolves the awaiting seat handler. When
     * `rollbackOnPersistError` is true (interactive viewer answers), a persistence failure restores
     * the pending entry and resolved history so disk, queue, seat, and subsequent retries agree.
     * @param {String}  requestId
     * @param {Object}  settlement
     * @param {Boolean} [settlement.rollbackOnPersistError=false]
     * @returns {Object|null}
     * @protected
     */
    settlePending(requestId, {decidedBy, option, persist=true, reason, rollbackOnPersistError=false, status}) {
        let me    = this,
            entry = me.pending.get(requestId);

        if (!entry) return null;

        const
            decidedAt     = new Date().toISOString(),
            outcome       = option ? 'selected' : 'cancelled',
            priorPending  = new Map(me.pending),
            priorResolved = new Map(me.resolved),
            record        = Object.freeze({
                asked    : entry.request.asked,
                decidedAt,
                decidedBy,
                option   : option ?? null,
                optionId : option?.optionId ?? null,
                outcome,
                reason,
                requestId,
                seatId   : entry.request.seatId,
                sessionId: entry.request.sessionId,
                since    : entry.request.since,
                status
            });

        me.pending.delete(requestId);
        me.recordResolved(record);

        if (persist) {
            try {
                me.persist()
            } catch (error) {
                if (rollbackOnPersistError) {
                    me.pending  = priorPending;
                    me.resolved = priorResolved;
                    throw error
                }
            }
        }

        me.cleanupEntry(entry);

        me.isDestroyed || me.fire('requestClosed', {
            ...record,
            request     : entry.request,
            waitingCount: me.getWaitingCount(entry.request.seatId)
        });

        entry.resolve(record);

        return record
    }
}

export default Neo.setupClass(PermissionService);
