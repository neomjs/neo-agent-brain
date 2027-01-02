/**
 * @module ai/services/fleet/modelLaneService
 * @summary Fleet wire service for reading and setting host-edge LM Studio model-lane switches
 * (`getModelLaneState` and `setModelLaneState`).
 *
 * Enforces:
 * - **Read-observe honesty:** reports each lane's decision (`enabled`, `updatedBy`, `updatedAt`,
 *   `reason`, `revision`), observed residency (`model`, `loaded`, `memoryBytes`, `observedAt`,
 *   `loadedAgainstDecision`), record health (`recordHealth`, `brokenRecord`, `recordError`), and
 *   host applicability (`applicable: false, reason: 'not-applicable'` on hosts without the `lms`
 *   task).
 * - **Operator-only writes:** stamps actor provenance strictly from Fleet transport admission
 *   (`admission.ownerPrincipal` or verified non-seat local custody), rejects caller-supplied
 *   provenance/spoof keys, and refuses seats, seat tokens, and unstamped viewers before touching
 *   applicability or disk state.
 */
import fs                               from 'node:fs';
import path                             from 'node:path';
import {isOwnerPrincipal}               from './SeatOperatorRegistryService.mjs';
import {describeOperatorSeatConflation} from './operatorSeatConflation.mjs';
import {
    createLmsModelLaneStore,
    isValidModelLane,
    LMS_MODEL_LANES,
    normalizeLaneReason
} from '../graph/lmsModelLaneStore.mjs';

/**
 * Caller-supplied provenance/identity keys refused on `setModelLaneState`; operator identity comes
 * strictly from server-stamped Fleet admission.
 * @type {ReadonlySet<String>}
 */
export const FORGED_MODEL_LANE_PROVENANCE_KEYS = Object.freeze(new Set([
    'actor', 'admittedPrincipal', 'decidedAt', 'decidedBy', 'from',
    'operator', 'operatorPrincipal', 'ownerPrincipal', 'principal',
    'provenance', 'subject', 'updatedAt', 'updatedBy',
    'viewer', 'viewerIdentity', 'who'
]));

const ALLOWED_SET_KEYS = new Set(['lane', 'enabled', 'expectedRevision', 'reason']);

/**
 * @summary Checks whether `value` is a plain JSON object.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/**
 * @summary Checks whether `value` is a safe non-negative integer.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonNegInt(value) {
    return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

/**
 * @summary Checks whether `params` carries any forged caller-supplied provenance key.
 * @param {*} params
 * @returns {Boolean}
 */
export function hasForgedModelLaneProvenanceKey(params) {
    return isPlainObject(params) && Object.keys(params).some(key => FORGED_MODEL_LANE_PROVENANCE_KEYS.has(key));
}

/**
 * @summary Builds the canonical closed lane-entry envelope when no observation is available or the
 * control does not apply on this host.
 * @param {String} lane
 * @returns {Object}
 * @private
 */
function buildEmptyLaneView(lane) {
    return {
        lane,
        enabled              : true,
        updatedBy            : null,
        updatedAt            : null,
        reason               : null,
        revision             : 0,
        model                : null,
        loaded               : null,
        memoryBytes          : null,
        contextLength        : null,
        observedAt           : null,
        loadedAgainstDecision: false
    };
}

/**
 * @summary Returns the honest `not-applicable` envelope for hosts without an LM Studio (`lms`) task
 * (Ollama, cloud, or container-only deployments).
 * @param {Object} [options={}]
 * @param {String} [options.reason='not-applicable']
 * @returns {Object}
 */
export function createNotApplicableModelLaneState({reason = 'not-applicable'} = {}) {
    return {
        applicable       : false,
        reason,
        revision         : 0,
        recordHealth     : {status: 'ok', error: null},
        brokenRecord     : false,
        recordError      : null,
        observationHealth: {status: 'missing', error: null},
        host             : null,
        observedAt       : null,
        lanes            : {
            embedding: buildEmptyLaneView('embedding'),
            chat     : buildEmptyLaneView('chat')
        }
    };
}

/**
 * @summary Validates operator-only admission for `setModelLaneState`.
 *
 * Accepts either:
 * - A forge-resolved plane `ownerPrincipal` (`owner:<connectionId>:<providerUserId>`), or
 * - A host-local authenticated cockpit admission (`{local: true, viewer}`) whose `viewer` does NOT
 *   collide with any registered seat identity.
 *
 * Refuses missing/unstamped admissions, seat tokens, registered seat identities, and any caller
 * rejected by an optional `isOperator` predicate.
 *
 * @param {Object|null} admission Server-stamped Fleet admission object.
 * @param {Object} [options={}]
 * @param {Function|null} [options.listRegisteredSeatIds=null] Returns registered seat ids for seat-conflation checks.
 * @param {Function|null} [options.isOperator=null] Optional `(actor, admission) => Boolean` operator oracle.
 * @returns {{ok: true, actor: String}|{ok: false, code: String, reason: String}}
 */
export function resolveModelLaneOperatorActor(admission, {
    listRegisteredSeatIds = null,
    isOperator            = null
} = {}) {
    if (!isPlainObject(admission)) {
        return {
            ok    : false,
            code  : 'no-principal',
            reason: 'Operator admission is required to change model lanes.'
        };
    }

    if (admission.source === 'seat-token' || admission.authSource === 'seat-token' || admission.isSeatCredential === true) {
        return {
            ok    : false,
            code  : 'seat-credential-refused',
            reason: 'A seat credential cannot change model lanes; only the operator may.'
        };
    }

    if (isOwnerPrincipal(admission.ownerPrincipal)) {
        if (typeof isOperator === 'function' && isOperator(admission.ownerPrincipal, admission) !== true) {
            return {
                ok    : false,
                code  : 'not-operator',
                reason: 'Only the operator can set a model lane.'
            };
        }

        return {ok: true, actor: admission.ownerPrincipal};
    }

    if (admission.local === true && typeof admission.viewer === 'string' && admission.viewer.trim().length > 0) {
        const
            viewer        = admission.viewer.trim(),
            registeredIds = typeof listRegisteredSeatIds === 'function' ? listRegisteredSeatIds() : [],
            conflation    = describeOperatorSeatConflation({viewerIdentity: viewer, registeredIds});

        if (conflation?.conflated === true) {
            return {
                ok    : false,
                code  : 'seat-identity-refused',
                reason: `Registered seat '${conflation.seatIdentity}' cannot change model lanes; only the operator may.`
            };
        }

        if (typeof isOperator === 'function' && isOperator(viewer, admission) !== true) {
            return {
                ok    : false,
                code  : 'not-operator',
                reason: 'Only the operator can set a model lane.'
            };
        }

        return {ok: true, actor: `local:${viewer}`};
    }

    return {
        ok    : false,
        code  : 'no-principal',
        reason: 'Operator admission is required to change model lanes.'
    };
}

/**
 * @summary Validates `setModelLaneState` parameters against its closed schema without checking
 * admission or disk state.
 * @param {*} params
 * @returns {{ok: true, lane: String, enabled: Boolean, expectedRevision: (Number|undefined), reason: (String|null)}|{ok: false, status: String, code: String, reason: String}}
 */
export function validateSetModelLaneParams(params) {
    if (!isPlainObject(params)) {
        return {
            ok    : false,
            status: 'rejected',
            code  : 'invalid-input',
            reason: 'setModelLaneState requires a plain object payload.'
        };
    }

    if (hasForgedModelLaneProvenanceKey(params)) {
        return {
            ok    : false,
            status: 'refused',
            code  : 'forged-provenance',
            reason: 'Caller-supplied identity or provenance fields are refused; operator identity comes strictly from admission.'
        };
    }

    for (const key of Object.keys(params)) {
        if (!ALLOWED_SET_KEYS.has(key)) {
            return {
                ok    : false,
                status: 'rejected',
                code  : 'invalid-input',
                reason: `Unknown setModelLaneState parameter '${key}'.`
            };
        }
    }

    if (!isValidModelLane(params.lane)) {
        return {
            ok    : false,
            status: 'rejected',
            code  : 'invalid-lane',
            reason: `Invalid lane '${String(params.lane)}'; expected 'embedding' or 'chat'.`
        };
    }

    if (typeof params.enabled !== 'boolean') {
        return {
            ok    : false,
            status: 'rejected',
            code  : 'invalid-enabled',
            reason: 'enabled must be a boolean.'
        };
    }

    if (params.expectedRevision !== undefined && !isNonNegInt(params.expectedRevision)) {
        return {
            ok    : false,
            status: 'rejected',
            code  : 'invalid-expected-revision',
            reason: 'expectedRevision must be a non-negative integer.'
        };
    }

    const checkedReason = normalizeLaneReason(params.reason);

    if (!checkedReason.ok) {
        return {
            ok    : false,
            status: 'rejected',
            code  : 'invalid-reason',
            reason: checkedReason.error
        };
    }

    return {
        ok              : true,
        lane            : params.lane,
        enabled         : params.enabled,
        expectedRevision: params.expectedRevision,
        reason          : checkedReason.value
    };
}

/**
 * @summary Handles `setModelLaneState` when no host-edge model-lane service is wired (e.g. cloud
 * or container-only Fleet servers): enforces forged-provenance and operator admission first, then
 * reports `not-applicable`.
 * @param {*} params
 * @param {Object|null} [admission=null]
 * @param {Object} [options={}]
 * @returns {Object}
 */
export function refuseUnwiredModelLaneSet(params, admission = null, {
    listRegisteredSeatIds = null,
    isOperator            = null
} = {}) {
    if (hasForgedModelLaneProvenanceKey(params)) {
        return {
            ok    : false,
            status: 'refused',
            code  : 'forged-provenance',
            reason: 'Caller-supplied identity or provenance fields are refused; operator identity comes strictly from admission.'
        };
    }

    const auth = resolveModelLaneOperatorActor(admission, {listRegisteredSeatIds, isOperator});

    if (!auth.ok) {
        return {ok: false, status: 'refused', code: auth.code, reason: auth.reason};
    }

    const checked = validateSetModelLaneParams(params);

    if (!checked.ok) {
        return checked;
    }

    return {
        ok    : false,
        status: 'refused',
        code  : 'not-applicable',
        reason: 'Model lane control does not apply on this host (no LM Studio task).'
    };
}

/**
 * @summary Determines whether the host has an active LM Studio (`lms`) task from resolved config
 * and host-edge state directory witnesses.
 * @param {Object} [options={}]
 * @param {String|null} [options.stateDir=null] Host-edge state directory.
 * @param {Boolean} [options.lmsEnabled=false] Whether `orchestrator.lms.enabled` is true in this process.
 * @param {Object|null} [options.store=null] Active lane store.
 * @param {Object} [options.fsModule=fs] Sync fs seam for tests.
 * @returns {Boolean}
 */
export function isHostLmsApplicable({
    stateDir   = null,
    lmsEnabled = false,
    store      = null,
    fsModule   = fs
} = {}) {
    if (lmsEnabled === true) {
        return true;
    }

    if (store && typeof store.readObservationSync === 'function') {
        const obs = store.readObservationSync();

        if (obs.exists && obs.ok && obs.observation?.applicable === true) {
            return true;
        }
    }

    if (typeof stateDir === 'string' && stateDir.trim()) {
        try {
            const
                statePath = path.join(stateDir.trim(), 'orchestrator-state.json'),
                parsed    = JSON.parse(fsModule.readFileSync(statePath, 'utf8'));

            if (isPlainObject(parsed) && Object.hasOwn(parsed, 'lms')) {
                return true;
            }
        } catch {
            // Absent or unreadable host-edge state file means no verified `lms` task.
        }
    }

    return false;
}

/**
 * @summary Creates the Fleet model-lane service backing `getModelLaneState` and `setModelLaneState`.
 * @param {Object} [options={}]
 * @param {String|null} [options.stateDir=null] Host-edge state directory.
 * @param {Object|null} [options.store=null] Pre-constructed `lmsModelLaneStore` (overrides `stateDir`).
 * @param {Boolean} [options.lmsEnabled=false] Whether `orchestrator.lms.enabled` is true in this process.
 * @param {Object} [options.configuredModels={}] Optional fallback `{embedding, chat}` model ids before first observation.
 * @param {String|null} [options.host=null] Optional fallback LM Studio host URL.
 * @param {Boolean} [options.applicable] Optional static applicability override (tests/deployments).
 * @param {Function|null} [options.isApplicable=null] Optional dynamic applicability predicate.
 * @param {Function|null} [options.listRegisteredSeatIds=null] Registered seat id reader for operator checks.
 * @param {Function|null} [options.isOperator=null] Optional operator identity predicate.
 * @param {Function|null} [options.onDecisionChanged=null] Optional best-effort hook after a persisted change.
 * @param {Object} [options.fsModule=fs] Sync fs seam for applicability checks.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {{getModelLaneState: Function, setModelLaneState: Function, store: Object}}
 */
export function createModelLaneService({
    stateDir              = null,
    store                 = null,
    lmsEnabled            = false,
    configuredModels      = {},
    host                  = null,
    applicable            = undefined,
    isApplicable          = null,
    listRegisteredSeatIds = null,
    isOperator            = null,
    onDecisionChanged     = null,
    fsModule              = fs,
    now                   = () => Date.now()
} = {}) {
    const activeStore = store || createLmsModelLaneStore({stateDir, syncFsModule: fsModule, now});

    /**
     * @summary Evaluates whether model-lane controls apply on this host.
     * @returns {Boolean}
     * @private
     */
    function checkApplicable() {
        if (typeof isApplicable === 'function') return Boolean(isApplicable());
        if (typeof applicable === 'boolean')    return applicable;

        return isHostLmsApplicable({stateDir, lmsEnabled, store: activeStore, fsModule});
    }

    /**
     * @summary Reads the combined operator decision and observed residency snapshot for both lanes.
     * @returns {Object}
     */
    function getModelLaneState() {
        if (!checkApplicable()) {
            return createNotApplicableModelLaneState();
        }

        const
            decisions = activeStore.readDecisionsSync(),
            obsState  = activeStore.readObservationSync(),
            observed  = obsState.observation,
            lanes     = {};

        for (const lane of LMS_MODEL_LANES) {
            const
                decisionLane = decisions.lanes[lane],
                obsLane      = observed?.lanes?.[lane] ?? null,
                loaded       = obsLane ? obsLane.loaded : null;

            lanes[lane] = {
                lane,
                enabled              : decisionLane.enabled,
                updatedBy            : decisionLane.updatedBy,
                updatedAt            : decisionLane.updatedAt,
                reason               : decisionLane.reason,
                revision             : decisionLane.revision,
                model                : obsLane?.model ?? configuredModels?.[lane] ?? null,
                loaded,
                memoryBytes          : obsLane ? obsLane.memoryBytes : null,
                contextLength        : obsLane ? obsLane.contextLength : null,
                observedAt           : obsLane ? obsLane.observedAt : null,
                loadedAgainstDecision: Boolean(loaded === true && decisionLane.enabled === false)
            };
        }

        return {
            applicable       : true,
            reason           : null,
            revision         : decisions.revision,
            recordHealth     : decisions.recordHealth,
            brokenRecord     : decisions.brokenRecord,
            recordError      : decisions.recordError,
            observationHealth: obsState.health,
            host             : observed?.host ?? host ?? null,
            observedAt       : observed?.observedAt ?? null,
            lanes
        };
    }

    /**
     * @summary Validates operator admission and input, persists one lane decision atomically with
     * optional CAS `expectedRevision`, triggers any reconcile hook, and returns the updated state.
     * @param {Object} [params={}]
     * @param {Object|null} [admission=null] Server-stamped Fleet admission.
     * @returns {Promise<Object>}
     */
    async function setModelLaneState(params = {}, admission = null) {
        if (hasForgedModelLaneProvenanceKey(params)) {
            return {
                ok    : false,
                status: 'refused',
                code  : 'forged-provenance',
                reason: 'Caller-supplied identity or provenance fields are refused; operator identity comes strictly from admission.'
            };
        }

        const auth = resolveModelLaneOperatorActor(admission, {listRegisteredSeatIds, isOperator});

        if (!auth.ok) {
            return {ok: false, status: 'refused', code: auth.code, reason: auth.reason};
        }

        const checked = validateSetModelLaneParams(params);

        if (!checked.ok) {
            return checked;
        }

        if (!checkApplicable()) {
            return {
                ok    : false,
                status: 'refused',
                code  : 'not-applicable',
                reason: 'Model lane control does not apply on this host (no LM Studio task).'
            };
        }

        const writeResult = await activeStore.setLane({
            lane            : checked.lane,
            enabled         : checked.enabled,
            updatedBy       : auth.actor,
            reason          : checked.reason,
            expectedRevision: checked.expectedRevision
        });

        if (!writeResult.ok) {
            return {
                ok    : false,
                status: writeResult.status ?? 'refused',
                code  : writeResult.code,
                reason: writeResult.reason,
                ...(writeResult.currentRevision !== undefined ? {currentRevision: writeResult.currentRevision} : {}),
                ...(writeResult.recordError ? {recordError: writeResult.recordError} : {})
            };
        }

        if (typeof onDecisionChanged === 'function') {
            try {
                await onDecisionChanged({
                    lane     : checked.lane,
                    enabled  : checked.enabled,
                    revision : writeResult.revision,
                    updatedBy: auth.actor
                });
            } catch {
                // Best-effort reconcile trigger never undoes a persisted operator decision.
            }
        }

        return {
            ok     : true,
            status : 'ok',
            changed: writeResult.changed,
            lane   : checked.lane,
            enabled: checked.enabled,
            ...getModelLaneState()
        };
    }

    return {
        getModelLaneState,
        setModelLaneState,
        store: activeStore
    };
}

/**
 * @summary Wires a model-lane service onto `FleetControlBridge` (or a bridge stub in tests).
 * @param {Object} options Service options plus optional `bridge`.
 * @returns {Object} The wired model-lane service instance.
 */
export function wireModelLaneService({bridge, ...options} = {}) {
    const service = createModelLaneService(options);

    if (bridge) {
        bridge.modelLaneService = service;
    }

    return service;
}
