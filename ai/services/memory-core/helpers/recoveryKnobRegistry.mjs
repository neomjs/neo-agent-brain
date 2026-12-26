/**
 * @module ai/services/memory-core/helpers/recoveryKnobRegistry
 * @summary The closed set of configuration knobs the recovery actuator may turn.
 *
 * A **knob** is the unit, not a config leaf. Several leaves can only move together — a nested timeout
 * window has an inner and an outer bound with an ordering invariant between them — and applying such a
 * pair one leaf at a time passes through a state that violates the invariant. For the generation window
 * that intermediate state inverts which branch a timeout takes, so a detector reading branch identity
 * goes blind exactly while actuation is in flight.
 *
 * Keying the set by knob rather than by leaf also keeps the transaction boundary here rather than in the
 * controller. A controller asks to *widen the mini-summary window* or *scale a declared container
 * memory ceiling*; it never names leaves, and so cannot compose an arbitrary set of them. That is what
 * keeps a recovery action a bounded config-and-lifecycle change rather than an arbitrary config-write
 * primitive: the actuator's authority is the enumerated set below, and widening it is a deliberate edit
 * here rather than an emergent property of a caller.
 *
 * This module is pure: no filesystem, no graph, no actuator coupling. It answers *what may be turned and
 * to what*, so the answer can be tested, and so a controller can bind against it before any actuator code
 * exists.
 */

/**
 * Fewest items the mini-summary sweep must still be able to attempt for the backfill to be draining
 * rather than crawling. Named rather than inlined so the ceiling it produces reads as a throughput trade
 * instead of a magic number a later reader will "tune".
 * @type {Number}
 */
const MINISUMMARY_MIN_ITEMS_PER_SWEEP = 4;

const
    MIB                                = 1024 ** 2,
    GIB                                = 1024 ** 3,
    DEFAULT_WORKING_SET_SAFETY_MARGIN  = 1.5,
    CONTAINER_MEMORY_CEILING_MIN_BYTES = 8 * GIB,
    CONTAINER_MEMORY_CEILING_MAX_BYTES = 16 * GIB,
    KB_SERVER_CEILING_MIN_BYTES        = 1536 * MIB,
    KB_SERVER_CEILING_MAX_BYTES        = 4 * GIB,
    MC_SERVER_CEILING_MIN_BYTES        = 2 * GIB,
    MC_SERVER_CEILING_MAX_BYTES        = 4 * GIB;

/**
 * @summary Builds the runtime context key names for one container-memory ceiling service.
 * @param {String} serviceKey Declared Compose service key.
 * @returns {{liveLimit: String, observedPeakWorkingSet: String, declaredHeapMb: String, direction: String}}
 */
export function ceilingContextKeysForService(serviceKey) {
    return {
        liveLimit             : `runtime.${serviceKey}.liveMemoryLimitBytes`,
        observedPeakWorkingSet: `runtime.${serviceKey}.observedPeakWorkingSetBytes`,
        declaredHeapMb        : `runtime.${serviceKey}.declaredHeapCeilingMb`,
        direction             : `runtime.${serviceKey}.scalingDirection`
    }
}

/**
 * @summary Computes the minimum safe lower memory ceiling floor for a container-memory ceiling knob.
 *
 * Enforces both:
 * 1. `observedPeakWorkingSetBytes * safetyMargin` over non-reclaimable working-set memory (excluding
 *    `inactive_file`), and
 * 2. for Node services declaring `nodeHeadroom`, `declaredHeapCeilingMb * MiB + totalNonHeapMb * MiB`
 *    so V8 old space plus semi-space overhead, native RSS, and the healthcheck probe never cross the
 *    cgroup limit into a silent kernel SIGKILL.
 *
 * Fails closed when working-set memory is unreadable/negative or when a Node service's declared V8
 * heap ceiling is absent, non-positive, or divergent.
 *
 * @param {Object} options
 * @param {String} options.knob Registered container-memory ceiling knob name.
 * @param {Number} options.observedPeakWorkingSetBytes Peak non-reclaimable working-set bytes.
 * @param {Number|null} [options.declaredHeapCeilingMb=null] Declared `--max-old-space-size` in MiB.
 * @returns {Object} Structured floor breakdown with `valid` and `effectiveFloorBytes`.
 */
export function computeCeilingWorkingSetFloorBytes({
    knob,
    observedPeakWorkingSetBytes,
    declaredHeapCeilingMb = null
} = {}) {
    if (!isKnownKnob(knob)) {
        return {valid: false, reason: 'unknown-knob', effectiveFloorBytes: null}
    }

    const descriptor   = RECOVERY_KNOBS[knob],
          safetyMargin = descriptor.safetyMargin;

    if (!Number.isFinite(safetyMargin) || safetyMargin <= 1) {
        return {valid: false, reason: 'invalid-safety-margin', effectiveFloorBytes: null}
    }

    if (!Number.isFinite(observedPeakWorkingSetBytes) || observedPeakWorkingSetBytes < 0) {
        return {valid: false, reason: 'working-set-unreadable', effectiveFloorBytes: null}
    }

    const workingSetFloorBytes = Math.ceil(observedPeakWorkingSetBytes * safetyMargin);

    let declaredHeapBytes      = 0,
        nativeHeadroomBytes    = 0,
        nodeHeadroomFloorBytes = 0;

    if (descriptor.nodeHeadroom) {
        if (!Number.isFinite(declaredHeapCeilingMb) || declaredHeapCeilingMb <= 0) {
            return {
                valid                 : false,
                reason                : 'node-heap-ceiling-unreadable',
                safetyMargin,
                workingSetFloorBytes,
                declaredHeapBytes     : null,
                nativeHeadroomBytes   : Math.ceil(descriptor.nodeHeadroom.totalNonHeapMb * MIB),
                nodeHeadroomFloorBytes: null,
                effectiveFloorBytes   : null
            }
        }

        declaredHeapBytes      = Math.ceil(declaredHeapCeilingMb * MIB);
        nativeHeadroomBytes    = Math.ceil(descriptor.nodeHeadroom.totalNonHeapMb * MIB);
        nodeHeadroomFloorBytes = declaredHeapBytes + nativeHeadroomBytes
    }

    return {
        valid              : true,
        reason             : null,
        safetyMargin,
        workingSetFloorBytes,
        declaredHeapBytes,
        nativeHeadroomBytes,
        nodeHeadroomFloorBytes,
        effectiveFloorBytes: Math.max(workingSetFloorBytes, nodeHeadroomFloorBytes)
    }
}

/**
 * @summary Builds one frozen container-memory ceiling knob descriptor with bidirectional bounds,
 * a discrete step ladder, and the working-set-safe bidirectional invariant.
 *
 * @param {Object} options
 * @param {String} options.knobName Closed registry key.
 * @param {String} options.serviceKey Declared Compose service key.
 * @param {String} options.description Human-readable rationale.
 * @param {String} options.leafPath Dotted config leaf path (`deploy.*.memoryCeilingBytes`).
 * @param {String} options.env Environment variable delivered to Docker Compose.
 * @param {Number[]} options.steps Ascending discrete byte steps (`steps[0] === min`, `steps.at(-1) === max`).
 * @param {Number} [options.safetyMargin=1.5] Multiplier applied to observed peak working set on downscale.
 * @param {Object|null} [options.nodeHeadroom=null] Measured non-heap headroom in MiB for Node services.
 * @returns {Object} Frozen knob descriptor.
 */
function createContainerMemoryCeilingKnob({
    knobName,
    serviceKey,
    description,
    leafPath,
    env,
    steps,
    safetyMargin = DEFAULT_WORKING_SET_SAFETY_MARGIN,
    nodeHeadroom = null
}) {
    const
        frozenSteps = Object.freeze([...steps]),
        min         = frozenSteps[0],
        max         = frozenSteps.at(-1),
        ctxKeys     = ceilingContextKeysForService(serviceKey),
        lowerReq    = nodeHeadroom
            ? Object.freeze([ctxKeys.liveLimit, ctxKeys.observedPeakWorkingSet, ctxKeys.declaredHeapMb])
            : Object.freeze([ctxKeys.liveLimit, ctxKeys.observedPeakWorkingSet]);

    return Object.freeze({
        description,
        serviceKey,
        steps        : frozenSteps,
        safetyMargin,
        nodeHeadroom : nodeHeadroom ? Object.freeze({...nodeHeadroom}) : null,
        requires     : Object.freeze([ctxKeys.liveLimit]),
        lowerRequires: lowerReq,
        /**
         * @summary Selects the next discrete automatic step in the requested scaling direction.
         *
         * Never clamps at band edges: a raise at or above `max` proposes `live * 2` and a lower at or
         * below `min` proposes `Math.floor(live / 2)` so registry validation refuses explicitly and
         * autonomy terminates observably instead of looping fake successes.
         *
         * @param {Object} [context={}] Runtime-resolved knob context.
         * @param {Object} [options={}]
         * @param {'raise'|'lower'} [options.direction='raise'] Requested scaling direction.
         * @returns {Object} Proposed values keyed by the knob's leaf path.
         */
        selectAutomaticValues: (context = {}, {direction} = {}) => {
            const live              = context[ctxKeys.liveLimit],
                  resolvedDirection = direction ?? context[ctxKeys.direction] ?? 'raise';

            if (!Number.isFinite(live) || live <= 0) {
                return {[leafPath]: NaN}
            }

            if (resolvedDirection === 'lower') {
                const lowerStep = [...frozenSteps].reverse().find(step => step < live),
                      selected  = lowerStep ?? Math.floor(live / 2);

                return {[leafPath]: selected}
            }

            const higherStep = frozenSteps.find(step => step > live),
                  selected   = higherStep ?? live * 2;

            return {[leafPath]: selected}
        },
        leaves: Object.freeze([
            // `resource` is load-bearing rather than descriptive. `role: 'ceiling'` says a leaf is an
            // upper bound; it does not say of WHAT. Matching on `role` + `resource: 'container-memory'`
            // ensures only cgroup memory ceiling leaves can authorize live `update-memory-limit` calls.
            Object.freeze({
                path    : leafPath,
                env,
                role    : 'ceiling',
                resource: 'container-memory',
                type    : 'number',
                min,
                max
            })
        ]),
        /**
         * @summary Materializer-only equality predicate for idempotent delivery reconciliation.
         *
         * Actuation requires a strict move (up or safely down), whereas host materialization on an
         * ordinary redeploy observes equality once the scaled ceiling is already live and must keep
         * delivering the same desired state without reverting to the Compose default.
         *
         * @param {Object} values
         * @param {Object} [context={}]
         * @returns {Boolean}
         */
        matchesCurrentDeployment: (values, context = {}) =>
            values[leafPath] === context[ctxKeys.liveLimit],
        invariants: Object.freeze([
            Object.freeze({
                id    : 'working-set-safe-bidirectional',
                reason: 'A ceiling move must bind against a finite positive live limit, never be a no-op, ' +
                        'and never lower a container without working-set proof strictly above ' +
                        'observedPeakWorkingSet * safetyMargin (plus declared V8 heap + native headroom ' +
                        'for Node services). An unknown, unlimited, or direction-mismatched bound refuses.',
                holds : (values, context = {}) => {
                    const live      = context[ctxKeys.liveLimit],
                          proposed  = values[leafPath],
                          direction = context[ctxKeys.direction];

                    if (!Number.isFinite(live) || live <= 0) return false;
                    if (proposed === live) return false;

                    if (proposed > live) {
                        return direction !== 'lower'
                    }

                    // Downscale (`proposed < live`): explicit working-set proof is mandatory so an
                    // older raise prescription or stale raise caller can never silently become a
                    // lowering instruction.
                    if (direction === 'raise') return false;

                    const floor = computeCeilingWorkingSetFloorBytes({
                        knob                       : knobName,
                        observedPeakWorkingSetBytes: context[ctxKeys.observedPeakWorkingSet],
                        declaredHeapCeilingMb      : context[ctxKeys.declaredHeapMb]
                    });

                    if (!floor.valid) return false;

                    return proposed > floor.effectiveFloorBytes
                }
            })
        ])
    })
}

/**
 * Every knob the actuator may turn. Adding an entry is a deliberate widening of the actuator's authority
 * and belongs in a ticket with a reason — which is the point of the set being closed and enumerated in
 * one place rather than inferred from call sites.
 *
 * `leaves` is ORDERED: entries are applied and validated in the sequence given, and `invariants` are
 * expressed over the resolved values by leaf path.
 * @type {Object}
 */
export const RECOVERY_KNOBS = Object.freeze({
    'container-memory-ceiling': createContainerMemoryCeilingKnob({
        knobName   : 'container-memory-ceiling',
        serviceKey : 'chroma',
        description: 'Bidirectionally scale the Chroma store\'s cgroup memory ceiling within [8, 16] GiB ' +
                     'with no restart. Upscale responds to sustained saturation; downscale requires a ' +
                     'sustained multi-hour low-watermark working set (excluding inactive_file) strictly ' +
                     'above observedPeakWorkingSet * 1.5 and zero active heavy maintenance.',
        leafPath    : 'deploy.chroma.memoryCeilingBytes',
        env         : 'NEO_CHROMA_MEMORY_LIMIT',
        steps       : [CONTAINER_MEMORY_CEILING_MIN_BYTES, 12 * GIB, CONTAINER_MEMORY_CEILING_MAX_BYTES],
        safetyMargin: DEFAULT_WORKING_SET_SAFETY_MARGIN,
        nodeHeadroom: null
    }),
    'kb-server-memory-ceiling': createContainerMemoryCeilingKnob({
        knobName   : 'kb-server-memory-ceiling',
        serviceKey : 'kb-server',
        description: 'Bidirectionally scale kb-server\'s cgroup memory ceiling within [1536 MiB, 4 GiB] ' +
                     'with no restart while preserving declared V8 --max-old-space-size plus measured ' +
                     'non-heap headroom (v8 semi-space + native RSS + healthcheck probe = 316 MiB).',
        leafPath    : 'deploy.kbServer.memoryCeilingBytes',
        env         : 'NEO_KB_SERVER_MEMORY_LIMIT',
        steps       : [KB_SERVER_CEILING_MIN_BYTES, 2 * GIB, 3 * GIB, KB_SERVER_CEILING_MAX_BYTES],
        safetyMargin: DEFAULT_WORKING_SET_SAFETY_MARGIN,
        nodeHeadroom: {
            v8OverheadMb  : 96,
            nativeMb      : 99,
            probeMb       : 121,
            totalNonHeapMb: 316
        }
    }),
    'mc-server-memory-ceiling': createContainerMemoryCeilingKnob({
        knobName   : 'mc-server-memory-ceiling',
        serviceKey : 'mc-server',
        description: 'Bidirectionally scale mc-server\'s cgroup memory ceiling within [2, 4] GiB with no ' +
                     'restart while preserving declared V8 --max-old-space-size plus measured non-heap ' +
                     'headroom (v8 semi-space + native RSS + healthcheck probe = 473 MiB).',
        leafPath    : 'deploy.mcServer.memoryCeilingBytes',
        env         : 'NEO_MC_SERVER_MEMORY_LIMIT',
        steps       : [MC_SERVER_CEILING_MIN_BYTES, 3 * GIB, MC_SERVER_CEILING_MAX_BYTES],
        safetyMargin: DEFAULT_WORKING_SET_SAFETY_MARGIN,
        nodeHeadroom: {
            v8OverheadMb  : 96,
            nativeMb      : 256,
            probeMb       : 121,
            totalNonHeapMb: 473
        }
    }),
    'minisummary-generation-window': Object.freeze({
        description: 'Nested generation timeouts for mini-summary backfill. Widened when generation ' +
                     'starvation is diagnosed; the inner bound guards a single generate call, the outer ' +
                     'bound guards the sweep that wraps it.',
        /**
         * Leaves this knob does NOT change but whose values bound it. The caller resolves these from the
         * live config and passes them as `context`, so a bound derived from another leaf stays correct
         * when that leaf moves — a hardcoded ceiling would silently go stale the moment it did.
         */
        requires        : Object.freeze(['memoryService.miniSummaryBackfillMaxRunMs']),
        minItemsPerSweep: MINISUMMARY_MIN_ITEMS_PER_SWEEP,
        leaves          : Object.freeze([
            Object.freeze({
                path: 'memoryService.generateMiniSummaryTimeoutMs',
                env : 'NEO_MC_GENERATE_MINI_SUMMARY_TIMEOUT_MS',
                role: 'inner',
                type: 'number',
                min : 1000,
                max : 600000
            }),
            Object.freeze({
                path: 'memoryService.miniSummaryTimeoutMs',
                env : 'NEO_MC_MINI_SUMMARY_TIMEOUT_MS',
                role: 'outer',
                type: 'number',
                min : 1000,
                max : 600000
            })
        ]),
        invariants: Object.freeze([
            Object.freeze({
                id    : 'inner-strictly-below-outer',
                reason: 'The outer timeout wraps the inner one. At inner >= outer the outer fires first, ' +
                        'so every failure moves from the inner falsy branch to the sweep\'s thrown branch ' +
                        'and a branch-reading detector loses its signal mid-actuation.',
                holds : values => values['memoryService.generateMiniSummaryTimeoutMs'] <
                                  values['memoryService.miniSummaryTimeoutMs']
            }),
            Object.freeze({
                id    : 'outer-leaves-room-for-a-draining-sweep',
                reason: 'The sweep has a fixed wall-clock budget, so a wider per-item timeout buys ' +
                        'per-item success by spending the number of items a sweep can attempt. Past a ' +
                        'point the sweep goes single-item and the backlog stops draining — while every ' +
                        'individual widening still looks like an improvement, because per-item success ' +
                        'rate rises as total output collapses. This refuses the step where the action ' +
                        'starts working against the outcome it is being taken for.',
                holds : (values, context = {}) => {
                    const budget = context['memoryService.miniSummaryBackfillMaxRunMs'];

                    // Unresolvable budget is not a licence to widen without limit. Refusing here is the
                    // same fail-closed rule the rest of this module follows: an unknown bound is a
                    // refusal, never an absent one.
                    if (!Number.isFinite(budget)) return false;

                    return values['memoryService.miniSummaryTimeoutMs'] <=
                           budget / MINISUMMARY_MIN_ITEMS_PER_SWEEP
                }
            })
        ])
    })
});

/**
 * @summary Finds the closed-registry container-memory ceiling knob declared for a service, if any.
 * @param {String} serviceKey Allowlisted Compose service key.
 * @returns {{knobName: String, descriptor: Object, leaf: Object}|null}
 */
export function findContainerMemoryCeilingKnob(serviceKey) {
    if (typeof serviceKey !== 'string' || serviceKey.length === 0) {
        return null
    }

    for (const [knobName, descriptor] of Object.entries(RECOVERY_KNOBS)) {
        if (descriptor?.serviceKey !== serviceKey) continue;

        const leaf = descriptor.leaves?.find(
            entry => entry.role === 'ceiling' && entry.resource === 'container-memory'
        );

        if (leaf) {
            return {knobName, descriptor, leaf}
        }
    }

    return null
}

/**
 * @summary Whether a name is a member of the closed set.
 * @param {String} knob
 * @returns {Boolean}
 */
export function isKnownKnob(knob) {
    return typeof knob === 'string' && Object.hasOwn(RECOVERY_KNOBS, knob)
}

/**
 * @summary The leaf paths a knob moves, in application order.
 * @param {String} knob
 * @returns {String[]} Empty for an unknown knob — callers must gate on {@link isKnownKnob} first.
 */
export function knobLeafPaths(knob) {
    return isKnownKnob(knob) ? RECOVERY_KNOBS[knob].leaves.map(leaf => leaf.path) : []
}

/**
 * @summary The leaf→environment bindings a knob delivers through, resolved from the registry.
 *
 * **This exists so a consumer never has to take an env key from a record it was handed.** The renderer
 * downstream accepts any uppercase identifier, so a record carrying its own `env` field would let a
 * forged prescription for one knob write an arbitrary numeric config key. The binding is registry
 * property, and this accessor is the only sanctioned way to learn it — same reason
 * {@link knobRequiredContext} exists: adding or rebinding a leaf must not require editing the caller.
 * @param {String} knob
 * @returns {Array<{path: String, env: String}>} Empty for an unknown knob — gate on {@link isKnownKnob}.
 */
export function knobEnvBindings(knob) {
    return isKnownKnob(knob)
        ? RECOVERY_KNOBS[knob].leaves.map(leaf => ({path: leaf.path, env: leaf.env}))
        : []
}

/**
 * @summary The leaf paths a caller must resolve and pass as `context` before a knob can be validated.
 *
 * These are leaves the knob does not change but is bounded by. Exposed so the actuator can resolve
 * exactly what it needs without knowing which invariants exist — adding a bound to a knob therefore does
 * not require editing its caller.
 * @param {String} knob
 * @returns {String[]}
 */
export function knobRequiredContext(knob) {
    return isKnownKnob(knob) ? [...(RECOVERY_KNOBS[knob].requires ?? [])] : []
}

/**
 * @summary Selects and validates the registry-owned automatic transaction for one semantic knob.
 *
 * This is intentionally narrower than accepting a caller-supplied formula. Automatic selection is
 * authority: every selectable policy is declared on its closed knob descriptor, next to the bounds
 * and invariants that can refuse it. Knobs without such a policy remain operator-authored only.
 *
 * The invalid candidate is returned alongside violations rather than clamped or discarded. That
 * makes the terminating proposal at a bound inspectable and lets the actuator record the exact reason
 * autonomy stopped without inventing a second validation vocabulary.
 *
 * @param {Object} options
 * @param {String} options.knob Knob name.
 * @param {Object} [options.context] Runtime-resolved knob context.
 * @param {'raise'|'lower'} [options.direction] Optional explicit scaling direction.
 * @returns {{valid: Boolean, values: Object|null, violations: String[]}}
 */
export function selectAutomaticKnobTransaction({knob, context, direction} = {}) {
    if (!isKnownKnob(knob)) {
        return {
            valid     : false,
            values    : null,
            violations: [`unknown knob '${knob}' — no automatic transaction can be selected`]
        }
    }

    const descriptor = RECOVERY_KNOBS[knob],
          selector   = descriptor.selectAutomaticValues;

    if (typeof selector !== 'function') {
        return {
            valid     : false,
            values    : null,
            violations: [`knob '${knob}' has no automatic value-selection policy`]
        }
    }

    if (direction !== undefined && direction !== 'raise' && direction !== 'lower') {
        return {
            valid     : false,
            values    : null,
            violations: [`invalid scaling direction '${direction}' — expected 'raise' or 'lower'`]
        }
    }

    const resolvedContext = context && typeof context === 'object' ? {...context} : {};

    if (direction && typeof descriptor.serviceKey === 'string') {
        const directionKey = ceilingContextKeysForService(descriptor.serviceKey).direction;

        if (resolvedContext[directionKey] !== undefined && resolvedContext[directionKey] !== direction) {
            return {
                valid     : false,
                values    : null,
                violations: [`conflicting scaling direction '${direction}' vs context '${resolvedContext[directionKey]}'`]
            }
        }

        resolvedContext[directionKey] = direction
    }

    const values     = selector(resolvedContext, {direction}),
          validation = validateKnobTransaction({knob, values, context: resolvedContext});

    return {...validation, values}
}

/**
 * @summary Validates a proposed knob transaction, returning every reason it is refused.
 *
 * Returns ALL violations rather than the first, because an operator or controller reading a refusal
 * needs to know what a valid proposal would look like, not just the earliest thing wrong with this one.
 *
 * Refusal is by name and total: a transaction that violates anything applies nothing. Partial
 * application is the failure this knob abstraction exists to prevent, so it must not be reachable
 * through validation either.
 * @param {Object} options
 * @param {String} options.knob Knob name.
 * @param {Object} options.values Proposed values, keyed by leaf path.
 * @param {Object} [options.context] Resolved values for the knob's `requires` leaves — the ones it does
 * not change but is bounded by. Supplied by the caller rather than read here, so this module stays pure
 * and a bound derived from another leaf is evaluated against that leaf's live value.
 * @returns {{valid: Boolean, violations: String[]}}
 */
export function validateKnobTransaction({knob, values, context} = {}) {
    const violations = [];

    if (!isKnownKnob(knob)) {
        return {valid: false, violations: [`unknown knob '${knob}' — the actuator turns only: ${Object.keys(RECOVERY_KNOBS).join(', ')}`]}
    }

    const {leaves, invariants, requires = []} = RECOVERY_KNOBS[knob],
          proposed                            = values  && typeof values  === 'object' ? values  : {},
          resolved                            = context && typeof context === 'object' ? context : {};

    // A bound the caller could not resolve is refused, not skipped. Silently dropping an unevaluable
    // invariant would make the widest transactions the easiest to authorize, which is backwards.
    for (const path of requires) {
        if (resolved[path] === undefined) {
            violations.push(`missing context '${path}' — knob '${knob}' is bounded by it and cannot be validated without it`);
        }
    }

    // A knob is atomic, so a partial proposal is refused rather than merged with current values. Merging
    // would make the resulting state depend on what the target happens to hold right now, which is
    // exactly the read the actuator cannot safely perform across a process boundary.
    for (const key of Object.keys(proposed)) {
        if (!leaves.some(leaf => leaf.path === key)) {
            violations.push(`'${key}' is not part of knob '${knob}'`);
        }
    }

    for (const leaf of leaves) {
        const value = proposed[leaf.path];

        if (value === undefined) {
            violations.push(`missing '${leaf.path}' — knob '${knob}' is applied whole, never leaf by leaf`);
            continue
        }
        if (leaf.type === 'number') {
            if (!Number.isFinite(value)) {
                violations.push(`'${leaf.path}' must be a finite number, received ${JSON.stringify(value)}`);
                continue
            }
            if (value < leaf.min || value > leaf.max) {
                violations.push(`'${leaf.path}' must be within ${leaf.min}..${leaf.max}, received ${value}`);
            }
        }
    }

    // Invariants are evaluated only once every leaf is present and individually sound, so a bounds
    // violation cannot surface as a confusing invariant failure.
    if (violations.length === 0) {
        for (const invariant of invariants) {
            if (!invariant.holds(proposed, resolved)) {
                violations.push(`invariant '${invariant.id}' violated — ${invariant.reason}`);
            }
        }
    }

    return {valid: violations.length === 0, violations}
}
